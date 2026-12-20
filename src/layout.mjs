// Figma's auto layout, run again on a materialized subtree (Converter.materialize) the way Figma lays out
// an instance again when its variant changes (a hover state with a smaller label, a wider gap): hug sizes
// children first, then fill sizes and positions parents first.
// Modelled: horizontal and vertical auto layout, padding, gap (also negative), primary alignment (start,
// center, end, auto spacing), counter alignment (also per child), fixed / hug / fill sizing and absolute
// children. A frame that uses anything else (wrap, grid, min/max sizes, baseline alignment, rotated
// children, strokes counted in the layout) keeps the layout it has.

const fin = v => (Number.isFinite(v) ? v : 0);
const isAuto = n => n.stackMode === 'HORIZONTAL' || n.stackMode === 'VERTICAL';
const axes = n => (n.stackMode === 'HORIZONTAL' ? ['x', 'y'] : ['y', 'x']);
const grows = k => k.stackChildPrimaryGrow > 0;
const stretches = k => k.stackChildAlignSelf === 'STRETCH';
const limited = s => { const v = s?.value; return !!v && ((v.x > 0 && v.x < 1e6) || (v.y > 0 && v.y < 1e6)); };
const rotated = k => { const t = k.transform || {}; return Math.abs(t.m01 || 0) > 1e-3 || Math.abs(t.m10 || 0) > 1e-3 || (t.m00 ?? 1) < 0 || (t.m11 ?? 1) < 0; };

function pads(n) {
  const l = fin(n.stackHorizontalPadding), t = fin(n.stackVerticalPadding);
  // an unset right / bottom padding is 0, not the left / top one (Figma's own layouts of such frames)
  return { x: [l, fin(n.stackPaddingRight)], y: [t, fin(n.stackPaddingBottom)] };
}

/**
 * Lay out `root` again. `kidsOf(n)` returns a node's (visible) children. Changes the nodes' size and
 * transform in place. Returns the frames laid out and the frames kept as they were.
 */
export function relayout(root, kidsOf) {
  const stats = { frames: 0, kept: 0 };
  // in the flow: not absolute, and taking space (Figma leaves out a layer it couldn't size, and an
  // empty group)
  const flowOf = n => kidsOf(n).filter(k => k.stackPositioning !== 'ABSOLUTE' && !k._noLayout && !((k.type === 'GROUP' || k.type === 'BOOLEAN_OPERATION') && !kidsOf(k).length));
  const supported = (n, flow) => !(n.stackWrap === 'WRAP' || n.stackCounterAlignItems === 'BASELINE' || n.strokesIncludedInLayout || limited(n.minSize) || limited(n.maxSize)
    || flow.some(k => rotated(k) || k.stackChildAlignSelf === 'BASELINE' || limited(k.minSize) || limited(k.maxSize))
    // auto spacing in a frame that hugs: spacing Figma doesn't store
    || (/^SPACE_/.test(n.stackPrimaryAlignItems || '') && n.stackPrimarySizing && n.stackPrimarySizing !== 'FIXED'));
  const hugs = (n, axis, flow) => {
    const [P] = axes(n);
    const sizing = axis === P ? n.stackPrimarySizing : n.stackCounterSizing;
    if (!sizing || sizing === 'FIXED' || !flow.length) return false; // nothing to hug: the size stays
    // a frame can't hug along an axis where a child fills it
    return !flow.some(k => (axis === P ? grows(k) : stretches(k)));
  };
  const setSize = (k, axis, v) => { k.size = { ...(k.size || { x: 0, y: 0 }), [axis]: v }; };
  const setPos = (k, axis, v) => { k.transform = { m00: 1, m01: 0, m10: 0, m11: 1, m02: 0, m12: 0, ...(k.transform || {}), [axis === 'x' ? 'm02' : 'm12']: v }; };

  const measure = n => {
    for (const k of kidsOf(n)) measure(k);
    if (!isAuto(n)) return;
    const flow = flowOf(n);
    if (!supported(n, flow)) { n._keepLayout = true; stats.kept++; return; }
    const [P, C] = axes(n), pad = pads(n), gap = fin(n.stackSpacing);
    if (hugs(n, P, flow)) setSize(n, P, pad[P][0] + pad[P][1] + flow.reduce((a, k) => a + fin(k.size?.[P]), 0) + gap * (flow.length - 1));
    if (hugs(n, C, flow)) setSize(n, C, pad[C][0] + pad[C][1] + Math.max(...flow.map(k => fin(k.size?.[C]))));
  };

  const place = n => {
    if (isAuto(n) && !n._keepLayout) {
      stats.frames++;
      const flow = flowOf(n);
      const [P, C] = axes(n), pad = pads(n);
      const innerP = fin(n.size?.[P]) - pad[P][0] - pad[P][1], innerC = fin(n.size?.[C]) - pad[C][0] - pad[C][1];
      const growing = flow.filter(grows);
      // auto spacing: the free space between the items (none left when an item fills: no gap)
      const between = /^SPACE_/.test(n.stackPrimaryAlignItems || '');
      let gap = between ? 0 : fin(n.stackSpacing);
      if (growing.length) {
        const fixed = flow.filter(k => !grows(k)).reduce((a, k) => a + fin(k.size?.[P]), 0);
        const each = Math.max(0, (innerP - fixed - gap * (flow.length - 1)) / growing.length);
        for (const k of growing) setSize(k, P, each);
      }
      for (const k of flow) if (stretches(k)) setSize(k, C, Math.max(0, innerC));
      const total = flow.reduce((a, k) => a + fin(k.size?.[P]), 0) + gap * Math.max(0, flow.length - 1);
      let at = pad[P][0];
      if (between) {
        const free = innerP - total;
        // content wider than the frame: the first and last items stay at the ends and overlap
        if (flow.length > 1) gap = free / (flow.length - 1);
        else if (flow.length === 1) at += free / 2; // Figma centers a single item
      } else if (n.stackPrimaryAlignItems === 'CENTER') at += (innerP - total) / 2;
      else if (n.stackPrimaryAlignItems === 'MAX') at += innerP - total;
      for (const k of flow) {
        const self = k.stackChildAlignSelf;
        const a = self && self !== 'AUTO' && self !== 'STRETCH' && self !== 'INHERIT' ? self : n.stackCounterAlignItems;
        const cs = fin(k.size?.[C]);
        setPos(k, P, at);
        setPos(k, C, stretches(k) || !a || a === 'MIN' ? pad[C][0] : a === 'CENTER' ? pad[C][0] + (innerC - cs) / 2 : a === 'MAX' ? pad[C][0] + innerC - cs : pad[C][0]);
        at += fin(k.size?.[P]) + gap;
      }
    }
    for (const k of kidsOf(n)) place(k);
  };

  measure(root);
  place(root);
  return stats;
}
