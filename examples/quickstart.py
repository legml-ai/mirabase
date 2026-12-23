"""The quickstart.sh walkthrough with the Python SDK: the same steps, and the same output line for line. Only the ids, the
file names and how many files the search finds can differ.

    pip install mirabase      # the published SDK; or ./sdk-python, built from this checkout
    eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)" && python3 examples/quickstart.py

With the source stack, load its values with eval "$(scripts/dev/stack.sh env)" instead.
"""
import json
import os
import sys
import uuid

from mirabase import (
    DEFAULT_BASE_URL,
    Mirabase,
    MirabaseAuthenticationError,
    MirabaseConfigError,
    MirabaseConnectionError,
    MirabaseError,
)

path = "/notes/launch-py.md"


def show(value):
    """One line of JSON, as `jq -c` prints it."""
    print(json.dumps(value, ensure_ascii=False, separators=(",", ":")))


print("1. write")
try:
    mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY
    v1 = mb.files.write(path, "The launch is on March 14.\nTina owns the checklist.\n", content_type="text/markdown")
except (MirabaseConfigError, MirabaseAuthenticationError, MirabaseConnectionError) as error:
    address = os.environ.get("MIRABASE_API_URL") or f"not set, so the default is {DEFAULT_BASE_URL} (Mirabase Cloud)"
    sys.exit(
        f"{error}\n\n"
        f"MIRABASE_API_URL is {address}.\n"
        "Set it to the address of your engine (the starter: http://127.0.0.1:4010) and MIRABASE_API_KEY to its key.\n"
        "examples/README.md, Before you start, has the commands."
    )
print("   version", v1["version_id"])

print("2. read (ETag names the version)")
file = mb.files.read(path)
print("etag:", file.etag)

print("3. edit with If-Match, then list versions")
v2 = mb.files.edit(path, {"old_text": "March 14", "new_text": "March 21"}, if_match=file.etag)
show({"version_id": v2["version_id"], "previous_version_id": v2.get("previous_version_id")})
show([version["id"] for version in mb.files.versions(path)])

print("4. diff against version 1, then revert to it")
print(mb.versions.diff({"path": path}, v1["version_id"]).get("unified_diff"))
reverted = mb.files.revert(path, v1["version_id"])
show({"latest_version_id": reverted["latest_version_id"]})

print("5. an agent works on a branch, then it is merged")
branch = mb.branches.create({"name": f"agent/checklist-{uuid.uuid4()}"})
draft = mb.files.write(
    "/notes/checklist-py.md",
    "- [ ] Freeze the API\n- [ ] Publish the SDK\n",
    branch=branch["id"],
    content_type="text/markdown",
)
show({"path": draft["path"], "changed": draft["changed"]})
checkpoint = mb.branches.checkpoints.create(branch["id"], "draft-1")
show({"id": checkpoint["id"], "name": checkpoint["name"]})
for item in mb.branches.diff(branch["id"]):
    print(item["change"], item["path"])
merge = mb.branches.merge(branch["id"], {"message": "Add the launch checklist", "on_conflict": "abort"})
show({"state": merge["state"], "merged": merge["merged"]})

print("6. search")
# The revert is indexed in the background. Until that is done, search can still return the version before it.
mb.processing.wait(reverted["latest_version_id"], until="searchable")
hits = mb.search("who owns the checklist")
show([{"path": hit.get("path"), "version_id": hit["version_id"]} for hit in hits[:3]])

print("7. answer (needs an LLM; 503 answer_not_configured without one)")
try:
    answer = mb.answer("When is the launch, and who owns the checklist?")
    citations = [{"path": one.get("path"), "version_id": one["version_id"]} for one in answer["citations"]]
    show({"status": answer["status"], "answer": answer["answer"], "citations": citations})
except MirabaseError as error:
    if error.code != "answer_not_configured":
        raise
    show({"error": error.code})
