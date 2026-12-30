type Point = [number, number];
type Segment = Point | [...Point, ...Point] | [...Point, ...Point, ...Point];
type Ink = string | CanvasGradient | null;

export function drawCrane(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  t: number,
  phase = 0,
  facing = -1,
) {
  if (!(width > 0)) return;
  const T = t + phase,
    { sin, cos, PI } = Math,
    ink = '#233b41',
    ivory = '#fffaf0',
    gold = '#bd8e59',
    edge = '#bd9d7c',
    fine = width >= 110;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale((-facing * width) / 400, width / 400);
  ctx.lineCap = ctx.lineJoin = 'round';

  // Two elastic beats followed by a long glide. Delay travels down each spar.
  function beat(lag: number) {
    const u = (((T - lag) % 6.8) + 6.8) % 6.8;
    if (u >= 4.4) return 0;
    const a = Math.min(1, u / 0.72, (4.4 - u) / 0.72);
    return sin((PI * a) / 2) ** 2 * sin((u * PI) / 1.1);
  }
  const b = beat(0.12);
  ctx.translate(0, 3.5 * b + 1.7 * sin(T * 1.72));
  ctx.rotate(0.012 * sin(T * 1.72) - 0.013 * b);
  function paint(fill: Ink, stroke: Ink, w = 1) {
    if (fill) {
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.lineWidth = w;
      ctx.strokeStyle = stroke;
      ctx.stroke();
    }
  }
  function path(fill: Ink, stroke: Ink, w: number, start: Point, ...segments: Segment[]) {
    ctx.beginPath();
    ctx.moveTo(...start);
    for (const a of segments) {
      if (a.length === 6) ctx.bezierCurveTo(...a);
      else if (a.length === 4) ctx.quadraticCurveTo(...a);
      else ctx.lineTo(...a);
    }
    if (fill) ctx.closePath();
    paint(fill, stroke, w);
  }
  function wash(a: Point, b: Point, ...colors: string[]) {
    const g = ctx.createLinearGradient(...a, ...b);
    colors.forEach((c, i) => g.addColorStop(i / (colors.length - 1), c));
    return g;
  }
  function feather(a: Point, z: Point, w: number, fill: Ink, outline: Ink, curve: number, shaft: Ink) {
    const dx = z[0] - a[0],
      dy = z[1] - a[1],
      d = Math.hypot(dx, dy) || 1;
    const p = (k: number, h: number): Point => [
      a[0] + dx * k - (dy * h) / d,
      a[1] + dy * k + (dx * h) / d,
    ];
    path(
      fill,
      outline,
      0.8,
      a,
      [...p(0.27, curve - w), ...p(0.95, -w), ...z],
      [...p(0.97, w * 0.72), ...p(0.39, curve + w), ...a],
    );
    if (fine && shaft) path(null, shaft, 0.84, p(0.16, 0), [...p(0.48, curve * 0.54), ...p(0.94, 0)]);
  }
  function wing(side: 1 | -1) {
    const far = side > 0,
      joints: [number, number, number][] = [[0, 0, 0]];
    let spread = 0,
      lift = 0;
    for (let i = 0; i < 4; i++) {
      const a =
        0.058 +
        0.032 * sin(1.72 * T + i * 0.33) +
        (0.405 + i * 0.064) * beat(0.11 * i) +
        side * 0.032 * sin(T * 1.3) +
        [0.05, -0.04, -0.025, 0.034][i]!;
      spread += 60 * cos(a);
      lift += 60 * sin(a);
      joints.push([spread, lift, [11, -2, -10, -3][i]!]);
    }
    // Project span and chord separately, so each feather retains its own length and curl.
    function project(s: number, c: number): Point {
      const i = Math.min(3, Math.floor(s / 60)),
        k = s / 60 - i;
      const m = (j: 0 | 1 | 2) => joints[i]![j] * (1 - k) + joints[i + 1]![j] * k;
      const f = c + m(2);
      return [-23 + f + side * 0.585 * m(0), -9 + f * 0.215 - side * 0.496 * m(0) - 0.72 * m(1)];
    }
    const base = far ? '#eee1cf' : '#fff6e7';
    const black = wash(project(35, 22), project(48, 92), '#192f35', '#43575a', '#2d4044');
    const pearl = wash(project(45, 0), project(45, 68), ivory, base, far ? '#d7bda0' : '#eed9c4');
    const line = far ? '#b59878' : '#ccac8d';
    path(
      black,
      null,
      0,
      project(0, 16),
      project(65, 19),
      project(120, 18),
      project(159, 32),
      project(160, 59),
      project(123, 78),
      project(69, 78),
      project(10, 68),
    );
    for (let i = 0; i < 15; i++) {
      const q = i / 14;
      const a = project(4 + q * 108, 13),
        z = project(8 + q * 153, 79 + 14 * sin(q * 2.8) - 10 * q);
      feather(
        a,
        z,
        11,
        fine ? wash(a, z, '#172e34', '#344548', '#536261', '#2d4147') : black,
        '#1d3238',
        side * 6,
        '#c3b494',
      );
    }
    for (let i = 0; i < 10; i++) {
      const q = i / 9;
      const a = project(96 + q * 42, 31 - q * 32);
      const z = project(165 + 84 * sin(q * 1.94) + 3 * sin(i * 2.4), 76 - q * 96);
      const light = i >= 5;
      feather(
        a,
        z,
        light ? 13 : 14,
        light ? wash(a, z, base, ivory, '#f7e8d8') : black,
        light ? line : ink,
        side * (11 - 25 * q),
        light ? '#d5b89b' : '#cdb694',
      );
    }
    path(
      pearl,
      line,
      1,
      project(0, 0),
      [...project(22, -7), ...project(42, -4), ...project(60, -4)],
      [...project(83, -5), ...project(107, -8), ...project(120, -4)],
      [...project(134, -1), ...project(148, 0), ...project(156, 6)],
      [...project(155, 21), ...project(126, 35), ...project(116, 39)],
      project(62, 40),
      project(0, 39),
    );
    for (let i = 0; i < 5; i++)
      feather(
        project(106 + i * 5, 4),
        project(155 + i * 6, 26 - 5 * i),
        8,
        pearl,
        line,
        side * 6,
        '#dbbd94',
      );
    for (let j = 0; j < 2; j++) {
      const n = j ? 18 : 14;
      for (let i = n; i >= 0; i--) {
        const q = i / n,
          s = q * 122;
        feather(
          project(s, j ? 1 : 12),
          project(
            s + (j ? 13 : 26) * q + 5,
            (j ? 27 - 13 * q * q : 55 - 27 * q * q) + 1.25 * sin(2 * i),
          ),
          j ? 8 : 11,
          pearl,
          line,
          side * 4,
          j ? null : '#ddc4a5',
        );
      }
    }
    path(
      pearl,
      null,
      0,
      project(0, -1),
      project(60, -3),
      project(120, -3),
      project(146, 0),
      project(119, 7),
      project(58, 13),
      project(0, 16),
    );
    path(
      null,
      ivory,
      2,
      project(1, 0),
      [...project(35, -6), ...project(56, 0), ...project(72, -2)],
      project(120, -2),
    );
    if (fine)
      for (let i = 0; i < 12; i++)
        path(null, '#d2af8066', 0.95, project(8 * i + 4, 1), [
          ...project(8 * i + 11, 1),
          ...project(8 * i + 20, 9),
        ]);
  }
  wing(1);
  // Legs and separated toes trail from the rump.
  for (const s of [-1, 1]) {
    const h = 38 + s * 5 + 2 * sin(T * 1.3 + s * 0.2),
      l = s === 1 ? 192 : 186;
    path(null, ink, 3.1, [37, 7], [107, 21 + s * 4], [l, h]);
    path(null, gold, 0.9, [107, 20 + s * 4], [l, h - 1]);
    path(null, ink, 1.6, [l + 6, h + 4], [l - 5, h - 1], [l + 8, h + 1]);
  }
  const body = wash([0, -20], [-6, 22], '#fffdf6', '#fff4e5', '#d7b89a');
  for (let i = 0; i < 6; i++)
    feather([19, 1], [114 - Math.abs(i - 2) * 6, 11 + 4 * i], 11, body, edge, 4, '#dec2a3');
  path(
    body,
    edge,
    1.2,
    [-75, -12],
    [-40, -30, 14, -19, 45, -3],
    [58, 3, 75, 12, 92, 13],
    [55, 21, -10, 28, -53, 5],
    [-67, 0, -72, -7, -75, -12],
  );
  // Dark throat and white nape follow a shallow S, with a steady bill.
  const h = -47 - 3 * b;
  path(
    ivory,
    edge,
    1.1,
    [-161, h],
    [-138, h - 20, -127, h + 3, -110, h + 15],
    [-87, -13, -73, -18, -47, -19],
    [-64, 1, -101, -12, -118, h + 22],
    [-140, h + 5, -147, h + 15, -161, h + 4],
  );
  path(
    ink,
    null,
    0,
    [-161, h + 1],
    [-151, h - 7, -145, h + 6, -133, h + 6],
    [-114, h + 7, -99, -9, -64, -12],
    [-94, -4, -114, h + 19, -132, h + 13],
    [-145, h + 9, -153, h + 12, -161, h + 5],
  );
  path(null, '#7a8984', 1.3, [-144, h + 7], [-112, h + 10, -106, -13, -77, -11]);
  path(
    '#df3720',
    '#aa3218',
    0.8,
    [-160, h - 3],
    [-155, h - 12, -140, h - 12, -135, h - 7],
    [-142, h - 4, -151, h - 5, -160, h - 3],
  );
  path(
    '#d2a05c',
    '#68482e',
    1,
    [-200, h + 4],
    [-188, h, -164, h - 2, -156, h - 1],
    [-155, h + 5],
    [-179, h + 3, -200, h + 4],
  );
  path(null, ink, 0.94, [-198, h + 4], [-157, h + 2]);
  ctx.beginPath();
  ctx.arc(-149, h, 2.5, 0, PI * 2);
  paint('#0d2023', '#dfb372', 1);
  wing(-1);
  ctx.restore();
}
