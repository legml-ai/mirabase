import { expect, test } from "vitest"

import { createPdfTextExtractor } from "../src/index.js"

/**
 * One page with two text runs. The font's ToUnicode table maps the glyphs A to D to the given text. A and B together
 * are 24.012 wide in Helvetica at 18 pt, so the second run starts exactly where the first one ends.
 */
function twoRunPdf(glyphs: Readonly<Record<string, string>>): Uint8Array {
  const hex = (text: string): string => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, "0")).join("")
  const stream = (body: string): string => `<< /Length ${body.length} >>\nstream\n${body}\nendstream`
  const map = Object.entries(glyphs).map(([code, text]) => `<${hex(code).slice(2)}> <${hex(text)}>`)
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    stream("BT /F1 18 Tf 72 700 Td (AB) Tj 24.012 0 Td (CD) Tj ET"),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 6 0 R >>",
    stream(["begincmap", "1 begincodespacerange", "<00> <FF>", "endcodespacerange", `${map.length} beginbfchar`, ...map, "endbfchar", "endcmap"].join("\n")),
  ]
  let pdf = "%PDF-1.4\n"
  const offsets = objects.map((body, index) => {
    const at = pdf.length
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`
    return `${String(at).padStart(10, "0")} 00000 n \n`
  })
  const size = objects.length + 1
  const xref = pdf.length
  pdf += `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

test.each([
  ["Latin with decomposed accents", { A: "c", B: "e\u0301", C: "d", D: "e" }, "ce\u0301de"],
  ["Thai", { A: "\u0E01", B: "\u0E23\u0E4C", C: "\u0E19", D: "\u0E32" }, "\u0E01\u0E23\u0E4C\u0E19\u0E32"],
])("%s: a glyph with its own combining mark puts no space before the next text run", async (_name, glyphs, expected) => {
  const { text } = await createPdfTextExtractor().extract({ bytes: twoRunPdf(glyphs), filename: "marks.pdf", mime: "application/pdf" })
  expect(text).toEqual([expected])
})
