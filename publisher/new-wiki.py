"""Generate a standalone Quartz repository and a companion notes branch."""
import argparse
import json
from pathlib import Path
import re
import subprocess as sp
import tempfile

cli = argparse.ArgumentParser(description=__doc__)
cli.add_argument("repository", help="owner/repo on GitHub")
cli.add_argument("domain", help="wiki.example.com")
cli.add_argument("title")
cli.add_argument("destination", type=Path)
args = cli.parse_args()
if not re.fullmatch(r"[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+", args.repository):
    cli.error("expected owner/repo")
if not re.fullmatch(r"[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*)+", args.domain):
    cli.error("expected a domain without protocol")
if not args.title.strip() or "\n" in args.title:
    cli.error("provide a single-line title")
base = Path(__file__).resolve().parents[1]
dst = args.destination.resolve()
dst.mkdir(parents=True, exist_ok=False)
# Export tracked files only, without the original wiki's Git history.
with tempfile.TemporaryFile() as output:
    sp.run(["git", "archive", "HEAD"], cwd=base, stdout=output, check=True)
    output.seek(0)
    sp.run(["tar", "-xf", "-"], cwd=dst, stdin=output, check=True)
config = dict(version=1, name=args.title, repository=args.repository,
              branch="notes", root="content", attachments="attachments",
              site="https://" + args.domain)
(dst / "quillbase.json").write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n")
settings = dst / "quartz.config.yaml"
text = settings.read_text()
for key, value in [("pageTitle", args.title), ("baseUrl", args.domain)]:
    text = re.sub(r"(?m)^  " + key + r":.*$", lambda _: "  " + key + ": " + json.dumps(value, ensure_ascii=False), text)
settings.write_text(text)
manifest = dst / "swallow.yaml"
manifest.write_text(re.sub(r"(?m)^(name|domain):.*$", lambda m: m[1]+": "+args.domain.split(".")[0], manifest.read_text()))
def git(*command, data=None):
    return sp.run(["git", *command], cwd=dst, input=data, capture_output=True,
                  text=True, check=True).stdout.strip()

git("init", "-b", "v5")
git("remote", "add", "origin", "git@github.com:"+args.repository+".git")
git("add", ".")
git("commit", "-m", "Set up wiki publishing")
blob = git("hash-object", "-w", "--stdin", data="# "+args.title+"\n")
content = git("mktree", data=f"100644 blob {blob}\tindex.md\n")
tree = git("mktree", data=f"040000 tree {content}\tcontent\n")
git("branch", "notes", git("commit-tree", tree, "-m", "Create homepage"))
print(f"Ready in {dst}. Push to an empty public repository: git push -u origin v5 notes")
