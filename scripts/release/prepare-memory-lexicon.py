"""Regenerate the offline synonym table. Build-time only; no user data as input."""
import collections
import hashlib
import io
import re
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COW = "https://raw.githubusercontent.com/omwn/omw-data/406bf83b3c507a3d1f26e88252d5d66893fd36bf/wns/cow/"
PWN = "https://raw.githubusercontent.com/nltk/nltk_data/550b6625bcef1f2abff2ff770a5a0d272c9c6b2a/packages/corpora/wordnet.zip"


def fetch(url, sha):
    with urllib.request.urlopen(url, timeout=30) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != sha:
        raise ValueError("Upstream checksum mismatch")
    return data


def main():
    synsets = collections.defaultdict(set)
    cow = fetch(COW + "wn-data-cmn.tab", "379fd2e41d3e1395f9f27cf23a39c6181849ffb4020c14a07ed2a4d4dd651122")
    for line in cow.decode().splitlines():
        parts = line.split("\t")
        if len(parts) == 3 and parts[1] == "cmn:lemma" and re.fullmatch(r"[\u3400-\u9fff]{2,12}", parts[2]):
            synsets[parts[0]].add(parts[2])
    pwn = fetch(PWN, "cbda5ea6eef7f36a97a43d4a75f85e07fccbb4f23657d27b4ccbc93e2646ab59")
    with zipfile.ZipFile(io.BytesIO(pwn)) as z:
        for pos in ["noun", "verb", "adj", "adv"]:
            for line in z.read("wordnet/data." + pos).decode().splitlines():
                if not line[:1].isdigit():
                    continue
                parts = line.split()
                key = parts[0] + "-" + ("a" if parts[2] == "s" else parts[2])
                for word in parts[4:4 + 2 * int(parts[3], 16):2]:
                    word = word.lower().replace("_", " ")
                    if re.fullmatch(r"[a-z][a-z -]{2,29}", word):
                        synsets[key].add(word)
        write_license("princeton-wordnet", z.read("wordnet/LICENSE"))
    write_license("chinese-wordnet", fetch(COW + "LICENSE", "81a3cb1f97e120581d67c71424f2de5dd96325d951f991e8a092147a2a4b2321"))
    groups = sorted({"\t".join(sorted(words)) for words in synsets.values() if 2 <= len(words) <= 24})
    out = ROOT / "src/main/memory-lexicon.tsv"
    out.write_bytes(("\n".join(groups) + "\n").encode())
    print(f"{len(groups)} synonym sets; {out.stat().st_size} UTF-8 bytes")


def write_license(name, data):
    (ROOT / f"licenses/{name}-LICENSE.txt").write_bytes(b"\n".join(line.rstrip() for line in data.splitlines()).rstrip() + b"\n")


if __name__ == "__main__":
    main()
