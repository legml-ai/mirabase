"""The quickstart.sh walkthrough with the Python SDK.

    pip install mirabase      # the published SDK; or ./sdk-python, built from this checkout
    eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)" && python3 examples/quickstart.py

With the source stack, load its values with eval "$(scripts/dev/stack.sh env)" instead.
"""
import uuid

from mirabase import Mirabase, MirabaseError

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY
path = "/notes/launch-py.md"

v1 = mb.files.write(path, "The launch is on March 14.\nTina owns the checklist.\n", content_type="text/markdown")
file = mb.files.read(path)
print("ETag:", file.etag)
v2 = mb.files.edit(path, {"old_text": "March 14", "new_text": "March 21"}, if_match=file.etag)
print("versions (newest first):", [version["id"] for version in mb.files.versions(path).take(2)])

diff = mb.versions.diff({"path": path}, v1["version_id"], to=v2["version_id"])
print(diff.get("unified_diff"))
reverted = mb.files.revert(path, v1["version_id"])
print("reverted to a new version:", reverted["latest_version_id"])

# An agent works on a branch. Nothing reaches main until the merge.
branch = mb.branches.create({"name": f"agent/checklist-{uuid.uuid4()}"})
draft = mb.files.write(
    "/notes/checklist-py.md",
    "- [ ] Freeze the API\n- [ ] Publish the SDK\n",
    branch=branch["id"],
    content_type="text/markdown",
)
print("branch write:", draft["path"], "changed:", draft["changed"])
checkpoint = mb.branches.checkpoints.create(branch["id"], "draft-1")
print("checkpoint:", checkpoint["name"], checkpoint["id"])
for item in mb.branches.diff(branch["id"]):
    print(item["change"], item["path"])
merge = mb.branches.merge(branch["id"], {"message": "Add the launch checklist", "on_conflict": "abort"})
print("merge:", merge["state"], "updated paths:", merge["merged"])

# Indexing runs in the background, so wait until search can find the reverted version.
mb.processing.wait(reverted["latest_version_id"], until="searchable")
hits = mb.search("who owns the checklist?")
print("search hits:", [(hit.get("path"), hit["version_id"]) for hit in hits[:3]])

try:
    answer = mb.answer("When is the launch, and who owns the checklist?")
    print(answer["status"], answer["answer"])
    for citation in answer["citations"]:
        print("source:", citation.get("path"), citation["version_id"])
except MirabaseError as error:
    if error.code != "answer_not_configured":
        raise
    print(error.code)  # the engine has no language model
