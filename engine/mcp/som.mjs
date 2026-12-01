// 苍蓝魔杖 · 零模型 UIA Set-of-Marks (SoM) 编号索引器（Wave 2 P1 · 借鉴 Browser Use / OmniParser）
// 直接消费 UIA BoundingRectangle，无需 GPU/视觉模型即可生成 [1]..[N] 编号坐标映射与 C# 标注参数。

export function buildSomIndex(nodes = [], { maxMarks = 60, minSize = 6 } = {}) {
  const marks = [];
  const seen = new Set();

  function visit(node) {
    if (!node || typeof node !== "object" || marks.length >= maxMarks) return;
    const rect = node.rect || node.bounds || node.boundingRectangle || null;
    if (rect) {
      const x = Math.round(Number(rect.x ?? rect.left ?? 0));
      const y = Math.round(Number(rect.y ?? rect.top ?? 0));
      const w = Math.round(Number(rect.w ?? rect.width ?? (Number(rect.right ?? 0) - x)));
      const h = Math.round(Number(rect.h ?? rect.height ?? (Number(rect.bottom ?? 0) - y)));
      const actionable =
        node.actionable !== false &&
        (node.isControlElement !== false) &&
        w >= minSize &&
        h >= minSize;
      const key = `${x},${y},${w},${h}`;
      if (actionable && !seen.has(key)) {
        seen.add(key);
        const id = marks.length + 1;
        marks.push({
          id,
          name: String(node.name || node.title || "").trim().slice(0, 80),
          controlType: String(node.controlType || node.role || "Control"),
          automationId: String(node.automationId || ""),
          rect: { x, y, w, h },
          cx: Math.round(x + w / 2),
          cy: Math.round(y + h / 2)
        });
      }
    }
    const children = Array.isArray(node.children) ? node.children : [];
    for (const c of children) visit(c);
  }

  for (const n of Array.isArray(nodes) ? nodes : [nodes]) visit(n);

  const legend = marks
    .map((m) => `[${m.id}] ${m.controlType} "${m.name || m.automationId || "unnamed"}" @ (${m.cx}, ${m.cy})`)
    .join("\n");

  return { count: marks.length, marks, legend };
}
