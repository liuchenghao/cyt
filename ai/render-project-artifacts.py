#!/usr/bin/env python3
"""Render a bounded project-flow PNG and reuse the bundled XMind builder."""
import importlib.util
import json
import sys
import zipfile
import xml.etree.ElementTree as ET
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def font(size):
    candidates = [
        '/System/Library/Fonts/STHeiti Light.ttc',
        '/System/Library/Fonts/PingFang.ttc',
        'C:/Windows/Fonts/msyh.ttc',
        '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
    ]
    for candidate in candidates:
        if Path(candidate).is_file():
            return ImageFont.truetype(candidate, size)
    raise RuntimeError('流程图渲染需要可用字体；建议安装 Noto Sans CJK')


def wrapped(draw, text, face, width, limit=3):
    lines, line = [], ''
    for char in str(text):
        if char == '\n' or draw.textbbox((0, 0), line + char, font=face)[2] > width:
            lines.append(line)
            line = '' if char == '\n' else char
        else:
            line += char
    if line:
        lines.append(line)
    return lines[:limit]


def render(data, output):
    diagram = data['diagram']
    nodes = diagram['nodes']
    if not 1 <= len(nodes) <= 50:
        raise ValueError('流程图只支持 1 至 50 个规格节点')
    height = max(320, len(nodes) * 140 + 80)
    image = Image.new('RGB', (1800, height), '#ffffff')
    draw = ImageDraw.Draw(image)
    title_font, body_font = font(23), font(18)
    middle = height // 2
    draw.rounded_rectangle((25, middle - 65, 300, middle + 65), radius=12, fill='#e8f1ff', outline='#5479ae', width=2)
    for i, line in enumerate(wrapped(draw, diagram['title'], title_font, 235)):
        draw.text((45, middle - 45 + i * 30), line, fill='#183556', font=title_font)
    for index, node in enumerate(nodes):
        top = 40 + index * 140
        center = top + 55
        draw.line([(300, middle), (335, middle), (335, center), (380, center)], fill='#7890ad', width=2)
        draw.polygon([(380, center), (369, center - 6), (369, center + 6)], fill='#7890ad')
        draw.rounded_rectangle((385, top, 1765, top + 110), radius=10, fill='#f5f8fc', outline='#a9bacf', width=2)
        for i, line in enumerate(wrapped(draw, node, body_font, 1320, 4)):
            draw.text((405, top + 10 + i * 23), line, fill='#253750', font=body_font)
    image.save(output / '项目流程.png', format='PNG')


if __name__ == '__main__':
    data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    output = Path(sys.argv[1])
    output.mkdir(parents=True, exist_ok=True)
    render(data, output)
    spec = importlib.util.spec_from_file_location('bundled_xmind', sys.argv[2])
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    target = module.build(data['tree'], output / '业务流程与测试点.xmind')
    with zipfile.ZipFile(target) as archive:
        ET.fromstring(archive.read('content.xml'))
        if len(json.loads(archive.read('content.json'))) != 2:
            raise ValueError('XMind 必须包含两张画布')
