// A layout force for boxes, not circles: any two boxes closer than `gap` on both axes are
// pushed apart along the axis where they overlap least. d3's collide force uses circles,
// which lets wide boxes overlap sideways, and an edge cannot be routed clear of a box that
// sits on top of another. Sweeps along x, so each tick costs about n log n.

export function forceBoxes(gap = 14, strength = 0.7) {
  let nodes = [];
  const force = () => {
    const order = nodes.slice().sort((a, b) => a.x - a.w / 2 - (b.x - b.w / 2));
    for (let i = 0; i < order.length; i++) {
      const a = order[i];
      const right = a.x + a.w / 2 + gap;
      for (let j = i + 1; j < order.length; j++) {
        const b = order[j];
        if (b.x - b.w / 2 >= right) break;
        const ox = (a.w + b.w) / 2 + gap - Math.abs(b.x - a.x);
        const oy = (a.h + b.h) / 2 + gap - Math.abs(b.y - a.y);
        if (ox <= 0 || oy <= 0) continue;
        if (ox < oy) {
          const s = (b.x >= a.x ? 1 : -1) * ox * strength * 0.5;
          a.vx -= s;
          b.vx += s;
        } else {
          const s = (b.y >= a.y ? 1 : -1) * oy * strength * 0.5;
          a.vy -= s;
          b.vy += s;
        }
      }
    }
  };
  force.initialize = (n) => { nodes = n; };
  return force;
}

/** How many pairs of boxes overlap by more than `slack` each way (boxes centred on x, y). */
export function overlaps(nodes, slack = 2) {
  let n = 0;
  for (let i = 0; i < nodes.length; i++) {
    const a = nodes[i];
    for (let j = i + 1; j < nodes.length; j++) {
      const b = nodes[j];
      const ix = (a.w + b.w) / 2 - Math.abs(a.x - b.x);
      const iy = (a.h + b.h) / 2 - Math.abs(a.y - b.y);
      if (ix > slack && iy > slack) n += 1;
    }
  }
  return n;
}
