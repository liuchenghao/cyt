#!/usr/bin/env python3
"""Write an XMind file from a sheet tree JSON. Used by the code-test-design skill."""

import json
import sys
import uuid
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape


def nid():
    return uuid.uuid4().hex[:26]


RIGHT = "org.xmind.ui.logic.right"


def topic_json(node):
    topic = {"id": nid(), "class": "topic", "title": node["title"], "structureClass": RIGHT}
    if node.get("note"):
        topic["notes"] = {"plain": {"content": node["note"]}}
    if node.get("label"):
        topic["labels"] = [node["label"]]
    children = node.get("children") or []
    if children:
        topic["children"] = {"attached": [topic_json(child) for child in children]}
    return topic


def content_json(sheets):
    body = []
    for sheet in sheets:
        root = topic_json(sheet["root"])
        body.append({"id": nid(), "class": "sheet", "title": sheet["title"], "rootTopic": root})
    return json.dumps(body, ensure_ascii=False, indent=2)


def topic_xml(node, indent):
    pad = "  " * indent
    parts = [f'{pad}<topic id="{nid()}" structure-class="{RIGHT}">', f"{pad}  <title>{escape(node['title'])}</title>"]
    if node.get("label"):
        parts.append(f"{pad}  <labels><label>{escape(node['label'])}</label></labels>")
    if node.get("note"):
        parts.append(f"{pad}  <notes><plain>{escape(node['note'])}</plain></notes>")
    children = node.get("children") or []
    if children:
        parts.append(f'{pad}  <children><topics type="attached">')
        for child in children:
            parts.append(topic_xml(child, indent + 2))
        parts.append(f"{pad}  </topics></children>")
    parts.append(f"{pad}</topic>")
    return "\n".join(parts)


def content_xml(sheets):
    sheets_xml = []
    for sheet in sheets:
        root_xml = topic_xml(sheet["root"], 2)
        sheets_xml.append(
            "\n".join(
                [
                    f'  <sheet id="{nid()}">',
                    root_xml,
                    f"    <title>{escape(sheet['title'])}</title>",
                    "  </sheet>",
                ]
            )
        )
    return "\n".join(
        [
            '<?xml version="1.0" encoding="UTF-8" standalone="no"?>',
            '<xmap-content xmlns="urn:xmind:xmap:xmlns:content:2.0" version="2.0">',
            *sheets_xml,
            "</xmap-content>",
            "",
        ]
    )


def build(tree, out):
    sheets = tree["sheets"]
    if not sheets:
        raise SystemExit("sheets 为空")
    meta = {"dataStructureVersion": "2", "layoutEngineVersion": "3", "creator": {"name": "Cursor", "version": "1.0.0"}}
    manifest = {"file-entries": {"content.json": {}, "content.xml": {}, "metadata.json": {}, "meta.xml": {}}}
    meta_xml = """<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<meta xmlns="urn:xmind:xmap:xmlns:meta:2.0" version="2.0">
  <Creator><Name>Cursor</Name><Version>1.0.0</Version></Creator>
</meta>
"""
    legacy_manifest = """<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<manifest xmlns="urn:xmind:xmap:xmlns:manifest:1.0">
  <file-entry full-path="content.xml" media-type="text/xml"/>
  <file-entry full-path="content.json" media-type="application/json"/>
  <file-entry full-path="metadata.json" media-type="application/json"/>
  <file-entry full-path="meta.xml" media-type="text/xml"/>
  <file-entry full-path="META-INF/" media-type=""/>
  <file-entry full-path="META-INF/manifest.xml" media-type="text/xml"/>
</manifest>
"""
    out.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("content.json", content_json(sheets))
        zf.writestr("content.xml", content_xml(sheets))
        zf.writestr("metadata.json", json.dumps(meta, ensure_ascii=False, indent=2))
        zf.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        zf.writestr("meta.xml", meta_xml)
        zf.writestr("META-INF/manifest.xml", legacy_manifest)
    return out


def main():
    if len(sys.argv) != 3:
        raise SystemExit("用法: python3 build_xmind.py tree.json 输出.xmind")
    tree = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    print(build(tree, Path(sys.argv[2])))


if __name__ == "__main__":
    main()
