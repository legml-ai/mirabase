import PostalMime from "postal-mime"
import type { Address, Attachment, Email } from "postal-mime"

import { extractArticle } from "./extract-article.js"
import { htmlToPlainText } from "./parsers.js"
import { decodeTextBytes, PermanentProcessingError } from "@mirabase/document-parsing"
import type { FilePayload, ParsedDocument } from "@mirabase/document-parsing"

// rfc822 (.eml / `message/rfc822`) parsing.
//
// A whole message must not fall through to the plain-text path: MIME headers, multipart boundaries and base64
// attachment blocks would be chunked and embedded as text. They are pure ASCII without NUL, so the binary check does
// not stop them.
//
// Transfer encodings (base64, quoted-printable), charsets and RFC 2047 encoded words are handled by postal-mime.
//
// Attachments are recorded as metadata only (name, type, size); their bytes never enter the text.

const MAX_EMAIL_BYTES = 32 * 1024 * 1024

// Mail has no base URL to resolve relative links against. The reserved `.invalid` TLD makes a resolved link an obvious
// placeholder.
const EMAIL_BASE_URL = "https://mail.invalid/"

function formatMailbox(mailbox: { readonly name: string; readonly address?: string | undefined }): string {
  const name = mailbox.name.trim()
  const address = mailbox.address?.trim() ?? ""
  if (name === "") return address
  if (address === "") return name
  return `${name} <${address}>`
}

function formatAddress(address: Address): string {
  return address.group === undefined ? formatMailbox(address) : address.group.map(formatMailbox).join(", ")
}

function attachmentBytes(content: Attachment["content"]): number {
  return typeof content === "string" ? content.length : content.byteLength
}

/**
 * Fallback for the body: `extractArticle` has a 200-character quality threshold that short mails fail, but short mails
 * must still be retrievable. Uses the same tag-stripping function as HTML files, which breaks lines between block
 * elements so adjacent blocks do not run together.
 */
function strippedHtml(html: string): string {
  try {
    return htmlToPlainText(html)
  } catch {
    return ""
  }
}

const REPLACEMENT_CHARACTER = "\uFFFD"
// The Content-Type header of a text body part (possibly folded). Used to add a charset only to text/* parts that
// declare none.
const TEXT_CONTENT_TYPE_HEADER = /^content-type:[ \t]*text\/[^\r\n]*(?:\r?\n[ \t][^\r\n]*)*/gimu

const BYTE_ORDER_MARK = "\u00EF\u00BB\u00BF"
// What postal-mime accepts in a header block: a fold, the `From ` line of a mailbox file, a field.
const HEADER_LINE = /^(?:[ \t]|From |[!-9;-~]*[ \t]*:)/u
// Fields that show that the header block goes on. A body line such as "Note: ..." has the form of a field, too.
const MAIL_FIELD =
  /^(?:from|to|cc|bcc|reply-to|subject|date|message-id|in-reply-to|references|received|mime-version|content-[a-z-]+)[ \t]*:/iu
const FIELD_NAME = /^[!-9;-~]+(?=:)/u
const SPACED_FIELD_NAME = /^([!-9;-~]+)[ \t]+(?=:)/u
// `name="a: b"` has the form of a field, too; below a line that ends in `;` it is a parameter.
const PARAMETER = /^[a-z][\w*-]*=/iu
// Below such a field stands no readable text, so the body cannot have started without an empty line.
const STRUCTURED_BODY =
  /^content-(?:transfer-encoding[ \t]*:[ \t]*(?:base64|quoted-printable)|type[ \t]*:[ \t]*(?:multipart|message)\/)/iu
const BOUNDARY = /;\s*boundary\s*=\s*(?:"([^"]*)"|([^\s;]+))/iu
// A forwarded message with one of these is an attachment, which is not read.
const ENCODED_OR_ATTACHED = /^content-(?:transfer-encoding:[ \t]*(?:base64|quoted-printable)|disposition:[ \t]*attachment)/iu
// postal-mime refuses a message with more header bytes, of which every line counts for 64, or with more parts.
const MAX_HEADER_BYTES = 2 * 1024 * 1024
const MAX_PARTS = 10_000

/** A file saved as UTF-16 with a byte order mark is converted to UTF-8, because postal-mime reads single bytes. */
function withoutUtf16(bytes: Uint8Array): Uint8Array {
  const littleEndian = bytes[0] === 0xff && bytes[1] === 0xfe
  if (!littleEndian && !(bytes[0] === 0xfe && bytes[1] === 0xff)) return bytes
  return new TextEncoder().encode(new TextDecoder(littleEndian ? "utf-16le" : "utf-16be").decode(bytes))
}

/** A header line in UTF-8 keeps its text around a damaged byte; postal-mime would read the whole line as windows-1252. */
function withIntactUtf8(line: string): string {
  if (!/[\u0080-\u00FF]/u.test(line)) return line
  const text = Buffer.from(line, "latin1").toString("utf8")
  const damaged = text.split(REPLACEMENT_CHARACTER).length - 1
  const intact = text.replace(/[\0-\u007F\uFFFD]/gu, "").length
  return damaged > 0 && intact > damaged ? Buffer.from(text, "utf8").toString("latin1") : line
}

/**
 * One header block as postal-mime 4 needs it: `lines` up to the empty line, `defaultType` for a part that names no
 * content type (empty for a message), and the start of the `body` below.
 *
 * Since 4.1.4 postal-mime ends the block at the first line that is neither a field nor a fold. When headers follow, such
 * a line becomes a fold of the field above or, with a colon in it (`X-Scan Result: clean`), a field without a name; no
 * line is removed. Headers follow below a line that ends in `;` or `,`, above a known mail field when the block ends like
 * a header, and always when the body is encoded or has parts. Otherwise the body starts there without an empty line.
 *
 * `Subject :`, which postal-mime takes for another field than `Subject:`, loses the space unless the block has both. A
 * multipart that names no boundary gets that of its first part.
 */
function readableHeaders(lines: string[], defaultType: string, body: string): {
  readonly headers: string; readonly rest: string
  readonly type: string; readonly boundary: string | undefined; readonly isMessage: boolean
} {
  // The separator line of a mailbox file, quoted by an export.
  if (lines[0]?.startsWith(">From ") === true) lines[0] = lines[0].slice(1)
  const isField = (at: number): boolean => HEADER_LINE.test(lines[at] ?? "")
  const isBlank = (at: number): boolean => lines[at]?.trim() === ""
  const isWrapped = (at: number): boolean => /[;,]\s*$/u.test(lines[at - 1] ?? "")
  const last = lines.length - 1
  const mailFields = lines.flatMap((line, at) => MAIL_FIELD.test(line) ? [at] : [])
  const isStructured = lines.some((line) => STRUCTURED_BODY.test(line))
  const lastHeader = isStructured ? last : isField(last) || isWrapped(last) ? mailFields.at(-1) ?? -1 : -1
  const names = new Set(lines.map((line) => FIELD_NAME.exec(line)?.[0].toLowerCase()))
  // Below a first line that is no field, one mail field shows a header block in a part, but not in a message: that may
  // be a text without headers which quotes one.
  const isBlock = lastHeader > 0 && (mailFields.length > 1 || defaultType !== "")
  const limit = isField(0) || isStructured || isBlock ? lines.length : 0
  let end = 0
  for (; end < limit; end += 1) {
    const line = withIntactUtf8(lines[end] ?? "")
    const goesOn = isWrapped(end)
    if ((isField(end) && !(goesOn && PARAMETER.test(line))) || isBlank(end)) {
      lines[end] = line.replace(SPACED_FIELD_NAME, (spaced, name: string) => names.has(name.toLowerCase()) ? spaced : name)
    } else {
      // A line of nothing but whitespace also separates the headers from the body.
      if (isBlank(end - 1) || (end > lastHeader && !goesOn)) break
      lines[end] = `${goesOn || !line.includes(":") ? " " : ":"}${line}`
    }
  }
  const headers = lines.slice(0, end)
  const from = headers.findIndex((line) => /^content-type:/iu.test(line))
  let to = from + 1
  while (/^[ \t]/u.test(headers[to] ?? "")) to += 1
  const type = from === -1 ? defaultType : headers.slice(from, to).join("").slice("content-type:".length).trim()
  let boundary: string | undefined
  if (/^multipart\//iu.test(type)) {
    const named = BOUNDARY.exec(type)
    boundary = named?.[1] ?? named?.[2] ?? /(?:^|\n)--([^"\r\n]+)\r*\n(?=content-)/iu.exec(body)?.[1]
    if (named === null && boundary !== undefined) {
      headers.splice(from, to - from, `Content-Type: ${type}; boundary="${boundary.trimEnd()}"\n`)
    }
  }
  return {
    headers: headers.join(""),
    rest: lines.slice(end).join(""),
    type,
    boundary: boundary?.trimEnd(),
    isMessage: /^message\/rfc822/iu.test(type) && !headers.some((line) => ENCODED_OR_ATTACHED.test(line)),
  }
}

/**
 * Repairs the header blocks of a message: its own, those of its parts and those of the messages forwarded in it.
 * Without that, a byte order mark, the `>From ` line of a mailbox export or a line wrapped without indentation would
 * turn the MIME source below it, base64 attachments included, into the text. The bodies stay as they are.
 */
function withReadableHeaders(bytes: Uint8Array): Uint8Array {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1")
  const source = raw.startsWith(BYTE_ORDER_MARK) ? raw.slice(BYTE_ORDER_MARK.length) : raw
  const lineAt = (from: number): string => {
    const end = source.indexOf("\n", from)
    return source.slice(from, end === -1 ? source.length : end + 1)
  }
  // The delimiter line of every multipart so far, and what a part of it is that names no content type.
  const partTypes = new Map<string, string>()
  const isDelimiter = (line: string): boolean => {
    if (!line.startsWith("--")) return false
    const value = line.trimEnd()
    return partTypes.has(value) || (value.endsWith("--") && partTypes.has(value.slice(0, -2)))
  }
  const nextDashes = (from: number): number => {
    if (source.startsWith("--", from)) return from
    const at = source.indexOf("\n--", from)
    return at === -1 ? source.length : at + 1
  }
  const pieces: string[] = []
  let headerBytes = 0
  let at = 0
  let type: string | undefined = ""
  while (type !== undefined) {
    const lines: string[] = []
    let line = lineAt(at)
    for (; !/^\r*\n?$/u.test(line) && !isDelimiter(line); line = lineAt(at)) {
      lines.push(line)
      at += line.length
      headerBytes += Math.max(line.length, 64)
      if (headerBytes > MAX_HEADER_BYTES) return bytes
    }
    if (pieces.length > 2 * MAX_PARTS) return bytes
    const block = readableHeaders(lines, type, source.slice(at, at + 1024))
    if (block.boundary !== undefined) {
      partTypes.set(`--${block.boundary}`, /^multipart\/digest/iu.test(block.type) ? "message/rfc822" : "text/plain")
    }
    at -= block.rest.length
    const from = at
    if (block.isMessage && block.rest === "" && line !== "" && !isDelimiter(line)) {
      // The forwarded message starts below the empty line.
      at += line.length
      type = ""
    } else {
      type = undefined
      if (partTypes.size === 0) at = source.length
      while (type === undefined && at < source.length) {
        at = nextDashes(at)
        const delimiter = lineAt(at)
        at += delimiter.length
        type = partTypes.get(delimiter.trimEnd())
      }
    }
    pieces.push(block.headers, source.slice(from, at))
  }
  const repaired = pieces.join("")
  return repaired === raw ? bytes : Uint8Array.from(Buffer.from(repaired, "latin1"))
}

/**
 * Whether an HTML part names its charset in a <meta> tag; postal-mime reads that from the first 1,024 bytes of the
 * part. A UTF-8 or UTF-16 label does not count: it is wrong when the bytes are not valid UTF-8. `rest` is the message
 * from the end of the part's Content-Type field on.
 */
function namesCharsetInMeta(rest: string): boolean {
  const body = rest.search(/\n\r?\n/u)
  return body !== -1 && /<meta\b[^<>]*\bcharset\s*=(?!["'\s]*utf-?(?:8|16))/iu.test(rest.slice(body, body + 1024))
}

/** The message with `charset` declared on every text part that names none, or undefined when every part names one. */
function withDeclaredCharset(bytes: Uint8Array, charset: string): Uint8Array | undefined {
  const raw = Buffer.from(bytes).toString("latin1")
  let patched = raw.replace(TEXT_CONTENT_TYPE_HEADER, (header, at: number) => {
    const end = at + header.length
    const named = /charset\s*=/iu.test(header)
      || (/^content-type:[ \t]*text\/html/iu.test(header) && namesCharsetInMeta(raw.slice(end, end + 4096)))
    return named ? header : `${header}; charset=${charset}`
  })
  // The message has no Content-Type at all (RFC default text/plain): add one at the top.
  const headEnd = /\r?\n\r?\n/u.exec(patched)?.index ?? patched.length
  if (!/^content-type:/imu.test(patched.slice(0, headEnd))) {
    patched = `Content-Type: text/plain; charset=${charset}\r\n${patched}`
  }
  return patched === raw ? undefined : Uint8Array.from(Buffer.from(patched, "latin1"))
}

function replacementCharacters(email: Email): number {
  return `${email.text ?? ""}${email.html ?? ""}`.split(REPLACEMENT_CHARACTER).length - 1
}

/**
 * Handles 8-bit bodies without a declared charset. postal-mime reads them as UTF-8, or as windows-1252 when they are
 * not UTF-8, and does not say which, so GBK text would be stored as Latin letters. When the message bytes are not valid
 * UTF-8, the encoding is guessed and declared on the parts without a charset, and the result counts when it has fewer
 * U+FFFD than the same parts read as UTF-8. When no single encoding fits the message, those parts are read as UTF-8: one
 * damaged byte then costs one character and not the whole text. The note goes into the downgrade list.
 *
 * Parts that name a charset, in the header or in an HTML <meta> tag, are untouched. Base64 and quoted-printable parts,
 * parts without a Content-Type and raw 8-bit header fields are not covered: postal-mime reads them as windows-1252.
 */
async function withGuessedBodyCharset(
  email: Email, bytes: Uint8Array, filename: string,
): Promise<{ readonly email: Email; readonly note: string } | undefined> {
  let charset: string | undefined
  try {
    const decoded = decodeTextBytes({ bytes, filename, mime: "message/rfc822" })
    if (decoded.source !== "sniffed") return undefined
    charset = decoded.encoding
  } catch {
    // No single encoding fits the message.
  }
  const asUtf8 = withDeclaredCharset(bytes, "utf-8")
  if (asUtf8 === undefined) return undefined
  const utf8 = await PostalMime.parse(asUtf8)
  if (charset === undefined) {
    if (replacementCharacters(utf8) <= replacementCharacters(email)) return undefined
    return { email: utf8, note: "body declares no charset and no known encoding fits; decoded as utf-8, invalid bytes replaced" }
  }
  const guessed = await PostalMime.parse(withDeclaredCharset(bytes, charset) ?? bytes)
  if (replacementCharacters(guessed) >= replacementCharacters(utf8)) return undefined
  return { email: guessed, note: `body declares no charset; decoded as ${charset} (sniffed, not declared)` }
}

type EmailBody = {
  readonly content: string
  readonly format: "text" | "markdown"
  readonly extractor: string
}

/**
 * Prefers text/plain; an HTML-only mail goes through the local article extraction, then falls back to tag stripping.
 */
function selectBody(email: Email, downgrades: string[]): EmailBody | undefined {
  const plain = email.text?.trim() ?? ""
  if (plain !== "") return { content: plain, format: "text", extractor: "mime-text-plain" }
  const html = email.html?.trim() ?? ""
  if (html === "") return undefined
  downgrades.push("email has no text/plain part; body taken from text/html")
  const article = extractArticle(html, EMAIL_BASE_URL)
  if (article !== undefined) return { content: article.markdown, format: "markdown", extractor: "mime-text-html" }
  downgrades.push("text/html did not pass the article-extraction quality gate (usually a short email); fell back to tag-stripped plain text")
  const stripped = strippedHtml(html)
  if (stripped === "") return undefined
  return { content: stripped, format: "text", extractor: "mime-html-stripped" }
}

function headerPreamble(email: Email, attachments: readonly string[]): string {
  const lines: string[] = []
  if (email.from !== undefined) lines.push(`发件人: ${formatAddress(email.from)}`)
  const to = (email.to ?? []).map(formatAddress).filter((value) => value !== "")
  if (to.length > 0) lines.push(`收件人: ${to.join(", ")}`)
  const cc = (email.cc ?? []).map(formatAddress).filter((value) => value !== "")
  if (cc.length > 0) lines.push(`抄送: ${cc.join(", ")}`)
  if (email.date !== undefined) lines.push(`时间: ${email.date}`)
  if (attachments.length > 0) lines.push(`附件: ${attachments.join("、")}`)
  return lines.join("\n")
}

function attachmentMeta(attachment: Attachment): Record<string, unknown> {
  return {
    filename: attachment.filename ?? "(未命名)",
    mime: attachment.mimeType,
    bytes: attachmentBytes(attachment.content),
    ...(attachment.disposition === null ? {} : { disposition: attachment.disposition }),
  }
}

function noRecallable(file: FilePayload, downgrades: readonly string[]): ParsedDocument {
  return {
    content: "",
    format: "text",
    meta: {
      filename: file.filename,
      modality: "email",
      outcome: "no_recallable_content",
      downgrades,
    },
    noRecallableContent: downgrades.join("; "),
  }
}

/**
 * Parses one mail into one retrievable document. The title is the Subject; the text starts with a header of sender,
 * recipients, time and attachment names so queries that mention them match.
 *
 * Terminal states:
 * - No text at all (attachments only, or an empty shell) -> `no_recallable_content`. Reprocessing the same mail gives
 *   the same result, so it is not retryable.
 * - postal-mime throws -> not a failure: fall back to plain-text decoding and record the downgrade, so a parser bug
 *   does not fail the whole entry.
 */
export async function parseEmailFile(file: FilePayload): Promise<ParsedDocument> {
  if (file.bytes.byteLength > MAX_EMAIL_BYTES) {
    // The size limit is a property of the input; a retry cannot change it.
    const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)}MB`
    throw new PermanentProcessingError(
      `document_too_large: email ${file.filename} is ${mb(file.bytes.byteLength)}, limit is ${mb(MAX_EMAIL_BYTES)}`,
    )
  }
  const downgrades: string[] = []
  if (file.bytes.byteLength === 0) {
    return noRecallable(file, ["email file is 0 bytes; nothing to parse"])
  }

  let email: Email
  try {
    const bytes = withReadableHeaders(withoutUtf16(file.bytes))
    email = await PostalMime.parse(bytes)
    const guessed = await withGuessedBodyCharset(email, bytes, file.filename)
    if (guessed !== undefined) {
      email = guessed.email
      downgrades.push(guessed.note)
    }
  } catch (error) {
    // Fall back to plain text rather than failing the entry, and record the downgrade.
    downgrades.push(`rfc822 parsing failed: ${error instanceof Error ? error.message : String(error)}; fell back to plain-text decoding`)
    const decoded = decodeTextBytes(file)
    const content = decoded.text.trim()
    if (content === "") return noRecallable(file, downgrades)
    return {
      content,
      format: "text",
      meta: { filename: file.filename, modality: "email", extractor: "raw-text-fallback", downgrades },
    }
  }

  const attachments = email.attachments.map(attachmentMeta)
  const attachmentLabels = attachments.map((item) => `${String(item["filename"])} (${String(item["mime"])})`)
  const body = selectBody(email, downgrades)
  const subject = email.subject?.trim() ?? ""

  if (body === undefined) {
    downgrades.push(
      attachments.length > 0
        ? `email has attachments but no body; attachment content is not parsed (${attachmentLabels.join(", ")})`
        : "email has neither a text/plain nor a text/html body",
    )
    // The subject is retrievable content: for an attachment-only mail it is often the only way to find it.
    if (subject !== "") {
      const preamble = headerPreamble(email, attachmentLabels)
      return {
        title: subject,
        content: preamble === "" ? subject : `${subject}\n\n${preamble}`,
        format: "text",
        meta: {
          filename: file.filename,
          modality: "email",
          extractor: "mime-headers-only",
          downgrades,
          ...(attachments.length === 0 ? {} : { attachments }),
        },
      }
    }
    return noRecallable(file, downgrades)
  }

  const preamble = headerPreamble(email, attachmentLabels)
  const heading = subject === "" ? "" : `${subject}\n\n`
  const content = `${heading}${preamble === "" ? "" : `${preamble}\n\n`}${body.content}`.trim()
  return {
    ...(subject === "" ? {} : { title: subject }),
    content,
    format: body.format,
    meta: {
      filename: file.filename,
      modality: "email",
      extractor: body.extractor,
      ...(email.from === undefined ? {} : { from: formatAddress(email.from) }),
      ...(email.to === undefined ? {} : { to: email.to.map(formatAddress) }),
      ...(email.date === undefined ? {} : { date: email.date }),
      ...(email.messageId === undefined ? {} : { messageId: email.messageId }),
      ...(attachments.length === 0 ? {} : { attachments }),
      ...(downgrades.length === 0 ? {} : { downgrades }),
    },
  }
}
