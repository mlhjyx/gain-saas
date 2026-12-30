<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { loginCloudScroll, loginCloudShip, loginCloudMist } from '@/assets/generated';
import { drawCrane } from './login-crane';

const props = defineProps<{ frozen: boolean; label: string }>();
const emit = defineEmits<{ explore: [] }>();
const picture = ref<HTMLCanvasElement>();
type Context = CanvasRenderingContext2D;
type Wake = { x: number; y: number; born: number };
type Point = [number, number];

const W = 1586,
  H = 992,
  sceneWidth = Math.min(947, W),
  paper = '#f9f1e2',
  { sin, cos, exp, pow, PI } = Math,
  tau = PI * 2;
const clamp = (v: number) => Math.max(0, Math.min(1, v)),
  frac = (v: number) => v - Math.floor(v);
const rand = (i: number) => frac(sin(i * 317.123 + 73.57) * 35164.5731);

let dispose: (() => void) | undefined;
onMounted(() => {
  const canvas = picture.value;
  const context = canvas?.getContext('2d');
  if (canvas && context) dispose = mountScroll(canvas, context);
});
onBeforeUnmount(() => dispose?.());

function mountScroll(canvas: HTMLCanvasElement, g: Context) {
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  const landscape = new Image(),
    ship = new Image(),
    mist = new Image();
  const floor = document.createElement('canvas'),
    vessel = document.createElement('canvas');
  let ready = false,
    visible = false,
    needsSize = true,
    t = 0,
    frame = 0,
    last = 0;
  let desktopLayout: boolean | undefined;
  let scale = 1,
    left = 0,
    top = 0;
  function stillAir() {
    return {
      x: 0,
      y: 0,
      u: 0,
      v: 0,
      last: -30,
      leave: -30,
      inside: false,
      dx: 0,
      dy: 0,
      pressure: 0,
      hit: 0,
      wakes: [] as Wake[],
      old: -30,
    };
  }
  let fx = stillAir();
  const channel = new Path2D(
    'M 0 560 C 72 526 60 501 196 490 Q 295 475 433 448 C 585 421 679 396 633 359 C 592 324 359 313 350 291 Q 369 274 455 279 Q 381 293 572 301 C 832 323 984 367 921 441 Q 874 488 718 548 C 542 604 760 575 841 619 Q 919 664 806 705 C 620 730 696 838 471 849 Q 314 886 291 932 Q 208 896 117 887 Q 165 809 0 811 Z',
  );
  const river =
    'M465 291 C394 304 736 308 752 392 C768 463 444 499 284 595 Q116 694 144 765 Q160 808 88 886';
  const wake = 'M148 755 Q204 754 279 740 C403 716 567 662 778 598';
  function trace(d: string) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    const len = p.getTotalLength(),
      a: Point[] = [];
    for (let j = 0; j <= 256; j++) {
      const r = p.getPointAtLength((len * j) / 256);
      a.push([r.x, r.y]);
    }
    return a;
  }
  const route = trace(river),
    foam = trace(wake);
  function haze(ctx: Context, x: number, y: number, w: number, h: number, c: string, a: number) {
    if (a < 0.003) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(w, h);
    const sh = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    sh.addColorStop(0, c);
    sh.addColorStop(1, 'transparent');
    ctx.globalAlpha = clamp(a);
    ctx.fillStyle = sh;
    ctx.fillRect(-1, -1, 2, 2);
    ctx.restore();
  }
  function dot(
    ctx: Context,
    x: number,
    y: number,
    w: number,
    h: number,
    ink: string,
    alpha: number,
    dir = 0,
  ) {
    if (alpha < 0.008) return;
    ctx.fillStyle = ink;
    ctx.globalAlpha = clamp(alpha);
    ctx.beginPath();
    ctx.ellipse(x, y, w, h, dir, 0, tau);
    ctx.fill();
  }
  function star(x: number, y: number, r: number, a: number) {
    dot(g, x, y, r * 1.6, 0.76, '#fff9ce', a);
    dot(g, x, y, 0.68, r, '#fffdee', a);
    dot(g, x, y, 1.5, 1.4, '#ffffff', a);
  }
  function fog(x: number, y: number, w: number, alpha: number, mirrored = false) {
    if (!mist.naturalWidth) return;
    g.save();
    g.translate(x, y);
    if (mirrored) g.scale(-1, 1);
    g.globalAlpha = alpha;
    g.drawImage(mist, 0, 0, w, (w * mist.naturalHeight) / mist.naturalWidth);
    g.restore();
  }
  function anchor(g: Context) {
    if (!ship.naturalWidth) return;
    // Hull landmarks use the original 1774px artwork, independent of WebP resolution.
    const i = ship,
      w = 684,
      k = w / 1774,
      bx = 210 * k,
      by = 865 * k,
      l = 1460 * k,
      dy = -317 * k,
      t = 0.97;
    g.save();
    g.translate(189, 735);
    g.rotate(-0.068);
    // The footprint follows the hull. Wind tears distant foam into short strokes.
    function line(u: number) {
      return u * dy + Math.sin(u * PI) * 10;
    }
    for (let j = 0; j < 70; j++) {
      const r = (j + 0.5) / 70;
      g.beginPath();
      g.moveTo(-15 * r, 0);
      for (let i2 = 0; i2 <= 37; i2++) {
        const u = i2 / 37;
        g.lineTo(
          l * u - 18 * r,
          line(u) +
            (42 * r + 4) * (0.96 - u * 0.41) * Math.min(1, 9 * u + 0.2) +
            2 * sin(t * 1.7 + u * 33 + r * 18) +
            1.5 * cos(t * 2.6 - r * 68),
        );
      }
      g.strokeStyle = '#05454b';
      g.globalAlpha = 0.24 * (1 - r) ** 1.6;
      g.lineWidth = 1.6;
      g.stroke();
    }
    g.globalAlpha = 1;
    g.drawImage(i, -bx, -by, w, w / 2);
    g.lineCap = 'round';
    for (let j = 0; j < 148; j++) {
      const u = frac(rand(j) + t * 0.035) * 1.23,
        v = rand(j + 115) - 0.27;
      const xx = u * l,
        yy = line(u) + v * (10 + 16 * u) + 2 * sin(t * 1.8 + u * 12 + j);
      g.globalAlpha = (0.82 - u * 0.64) * 0.89;
      g.strokeStyle = j % 3 == 0 ? '#c5f5e8' : '#fffee4';
      g.lineWidth = 0.6 + rand(j + 77) * 2.7;
      const len = 5 + rand(j + 43) * 31;
      g.beginPath();
      g.moveTo(xx, yy);
      g.quadraticCurveTo(xx + len * 0.6, yy + 2.7, xx + len, yy + (dy * len) / l);
      g.stroke();
    }

    for (let m = 0; m < 66; m++) {
      const q = rand(428 + m),
        s = rand(m + 45),
        u = rand(m + 771),
        z = s * 186 - 6,
        yy = line(s * 0.15) + s * q * 19 - 5 + sin(s * 25 + q * 15) * 2;
      g.globalAlpha = (1 - s) * 0.68;
      g.strokeStyle = u > 0.7 ? '#abf1e9' : '#fffdfa';
      g.lineWidth = 1.1 + u * 2;
      g.beginPath();
      g.moveTo(z, yy);
      g.quadraticCurveTo(z + 12, yy - 4 * q, z + 21 + u * 20, yy - 2);
      g.stroke();
    }
    for (let j = 0; j < 110; j++) {
      const h = rand(j + 71),
        q = rand(j + 899);
      dot(
        g,
        -13 + 92 * h,
        (-31 * q + 5) * sin(h * PI) - h * 6,
        0.5 + 1.8 * rand(j + 9),
        0.5 + 1.5 * h,
        '#fffdf0',
        0.8 * (1 - q * q),
      );
    }
    g.restore();
  }
  function paintLayer(layer: HTMLCanvasElement, width = layer.width) {
    g.save();
    g.resetTransform();
    g.globalAlpha = 1;
    g.drawImage(layer, 0, 0, width, layer.height, 0, 0, width, layer.height);
    g.restore();
  }
  function layStrokes(
    path: Point[],
    front: number,
    tail: number,
    alpha: number,
    width: number,
    ink: string,
    ripple = 0,
  ) {
    const hi = Math.min(256, Math.floor(front * 256)),
      lo = Math.max(0, Math.floor(256 * (front - tail)));
    if (hi <= lo || alpha < 0.002) return;
    g.lineWidth = width;
    g.lineCap = 'round';
    g.strokeStyle = ink;
    for (let j = lo; j < hi; j += 3) {
      const p = clamp((front - j / 256) / tail);
      g.globalAlpha = alpha * pow(1 - p, 0.78);
      g.beginPath();
      for (let k = j; k <= Math.min(j + 3, hi); k++) {
        const u = path[k]!;
        g.lineTo(u[0], u[1] + ripple * sin(k * 0.085 + t * 1.8));
      }
      g.stroke();
    }
  }
  function gild(path: Point[], front: number, tail: number, alpha: number) {
    if (alpha < 0.015) return;
    g.save();
    layStrokes(path, front, tail, alpha * 0.12, 9, '#ffda7a');
    layStrokes(path, front, tail, alpha * 0.9, 2.9, '#ffcb63');
    layStrokes(path, front, tail, alpha, 1.15, '#fffbd5');
    layStrokes(path, front - 0.034, tail * 0.72, alpha * 0.65, 1.1, '#ffe09c', 5);
    if (front < 1) {
      const [x, y] = path[Math.floor(clamp(front) * 256)]!;
      haze(g, x, y, 18, 17, '#ffc146', alpha * 0.76);
      star(x, y, 5.6, alpha);
    }
    for (let j = 0; j < 33; j++) {
      const r = frac(rand(j + 15) + t * 0.37),
        i = Math.floor((front - r * tail) * 256);
      if (i < 0 || i > 256) continue;
      const [x, y] = path[i]!,
        s = (rand(j + 99) - 0.45) * r * 28;
      dot(
        g,
        x + s * 0.6,
        y + s,
        0.65 + rand(j) * 1.1,
        0.5 + rand(j),
        j % 2 ? '#ffcb65' : '#fff5ac',
        alpha * (1 - r) * 0.86,
      );
    }
    g.restore();
  }
  function gleam(t: number, a: number) {
    g.save();
    g.clip(channel);
    for (let j = 0; j < 172; j++) {
      const u = rand(341 + j),
        h = rand(197 + j);
      const p = 0.06 + 0.65 * frac(rand(j + 242) + t * (0.004 + 0.002 * h));
      const [x, y] = route[Math.floor(p * 256)]!;
      const sx = x + (u - 0.5) * (Math.min(1, p * 3) * 395 + 12),
        sy = y + (h - 0.5) * (25 + p * 84);
      const gl = pow(0.5 + 0.5 * sin(j * 14 + t * (0.72 + 1.3 * h)), 3);
      dot(
        g,
        sx,
        sy,
        0.55 + 7 * gl * h,
        0.48 + 0.6 * u,
        '#fffbdc',
        gl * (0.32 + a * 0.3),
        p > 0.18 ? -0.21 : 0.09,
      );
    }
    for (let i = 0; i < 106; i++) {
      const x = 18 + 761 * rand(i + 1),
        y = 642 + rand(i + 810) * 241;
      const z = pow(0.5 + 0.5 * sin(t * (1 + rand(i + 7)) + i * 4), 4);
      dot(
        g,
        x + 4 * sin(t * 0.29 + i),
        y,
        1.7 + rand(i + 41) * 9,
        0.35 + rand(i + 301) * 0.58,
        '#fffede',
        z * (0.48 + 0.4 * a),
        -0.22,
      );
    }
    g.restore();
  }

  function ripple(o: Wake, opacity: number) {
    const p = (t - o.born) / 1.34;
    if (p < 0 || p >= 1) return;
    const a = pow(1 - p, 1.18) * clamp(p * 16) * opacity;
    if (a < 0.007) return;
    const w = 14 + 99 * (1 - (1 - p) ** 1.7),
      h = w * (0.28 + (0.045 * o.y) / H);
    g.save();
    g.translate(o.x - 17 * p, o.y + 6 * p);
    g.rotate(-0.14);
    haze(g, 0, 0, w, h, '#d0ffe5', 0.13 * a);
    for (let n = 0; n < 2; n++) {
      const r = w * (1 - n * 0.17) - n * 7;
      if (r < 5) continue;
      for (let j = 0; j < 4; j++) {
        const angle = 1.571 * j + n * 0.24 + t * 0.09;
        g.globalAlpha = a * (n === 0 ? 0.83 : 0.64) * (0.78 + 0.2 * sin(j * 3 + 1.2 * n + t));
        g.lineWidth = (n === 0 ? 2.1 : 1.46) * (1.1 - p * 0.35);
        g.strokeStyle = n === 1 ? '#ffda89' : '#fffbe1';
        g.beginPath();
        g.ellipse(0, 0, r, r * 0.267, 0, angle, angle + 1.09 + 0.44 * rand(j + 17 * n));
        g.stroke();
      }
    }
    for (let j = 0; j < 13; j++) {
      const ang = rand(j + 89) * tau,
        r = w * (0.91 + 0.17 * sin(j + o.born));
      dot(
        g,
        r * cos(ang),
        r * 0.267 * sin(ang),
        rand(j + 11) * 2 + 0.4,
        0.52 + rand(j + 31),
        '#ffeba1',
        a,
      );
    }
    g.restore();
  }
  function restingWater(t: number, a: number) {
    g.save();
    g.clip(channel);
    g.lineCap = 'round';
    for (let j = 0; j < 56; j++) {
      const u = rand(j + 225),
        z = frac(rand(j + 67) + t * 0.049),
        v = rand(j + 30);
      const x = 182 + z * 580,
        y = 739 - z * 158 + 11 * sin(z * PI) + (u - 0.42) * 21 + sin(z * 34 + t * 0.96 + u * 23) * 2.4;
      g.beginPath();
      g.moveTo(x, y);
      g.quadraticCurveTo(x + 9, y - 4, x + 6 + v * 20, y - v * 6);
      g.strokeStyle = '#e7fff3';
      g.globalAlpha = (0.27 + a * 0.14) * (1 - z) * sin(z * PI) * 1.7;
      g.lineWidth = 1.32 + u * 1.4;
      g.stroke();
    }
    for (let j = 0; j < 25; j++) {
      const s = frac(rand(j * 17) + t * 0.25);
      dot(
        g,
        182 + rand(j + 80) * 77 * s,
        738 - s * 19 * rand(j + 88) + s * s * 7,
        1.4,
        0.8,
        '#f6fff6',
        0.55 * sin(s * PI),
      );
    }
    g.restore();
  }
  function goldenWind(x: number, y: number, a: number) {
    g.save();
    haze(g, x, y, 110, 68, '#fff8dc', a * 0.26);
    for (let j = 0; j < 17; j++) {
      const u = frac(rand(j + 12) + t * 0.24),
        v = rand(j + 63);
      const sx = x + (u - 0.5) * 174,
        sy = y + (v - 0.5) * 58 - 12 * sin(u * PI + v);
      const z = sin(PI * u) ** 2 * (0.5 + 0.5 * cos(t * 3 + j)) * a;
      if (j % 5) dot(g, sx, sy, 1.1 + 1.1 * v, 0.55 + v, '#ffe89a', z);
      else star(sx, sy, 4.2 + v, z * 0.96);
    }
    g.restore();
  }
  function quiet() {
    if (fx.inside) {
      fx.inside = false;
      fx.leave = t;
    }
  }
  function breeze(x: number, y: number) {
    if (x < 0 || y < 0 || x > sceneWidth || y >= H) {
      quiet();
      return;
    }
    if (fx.inside && Math.hypot(fx.x - x, fx.y - y) < 0.9) return;
    if (!fx.inside) {
      fx.u = x;
      fx.v = y;
    }

    fx.inside = true;
    fx.last = t;
    fx.x = x;
    fx.y = y;
    const prev = fx.wakes.at(-1);
    if (y > 281 && t - fx.old > 0.265 && (!prev || Math.hypot(prev.x - x, prev.y - y) > 77)) {
      fx.wakes.push({ x, y, born: t });
      fx.old = t;
    }
  }
  function adjust(dt: number) {
    const k = 1 - exp(-dt * 8.3);
    const age = t - fx.last;
    const strength = fx.inside ? clamp((1.45 - age) / 1.21) : 0;
    fx.pressure +=
      (strength - fx.pressure) *
      (1 - exp(-dt * (strength > fx.pressure ? 15.5 : fx.inside ? 6.8 : 10.6)));
    fx.u += (fx.x - fx.u) * k;
    fx.v += (fx.y - fx.v) * k;
    fx.dx += (((fx.x - 438) / 505) * fx.pressure - fx.dx) * k;
    fx.dy += (((fx.y - 438) / 527) * fx.pressure - fx.dy) * k;
    fx.hit += (clamp(1.52 - Math.hypot((fx.x - 452) / 311, (fx.y - 593) / 146)) * strength - fx.hit) * k;
    fx.wakes = fx.wakes.filter((o) => t - o.born < 1.42);
  }
  function paint(full = false) {
    g.setTransform(scale, 0, 0, scale, left, top);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    // All moving artwork is clipped to sceneWidth. The rest of the painting
    // behind the form only needs to be copied when the canvas is resized.
    paintLayer(floor, full ? floor.width : vessel.width);
    const a = fx.pressure * clamp((sceneWidth - fx.u) / 115),
      x = fx.u,
      y = fx.v,
      dx = fx.dx,
      dy = fx.dy;
    g.save();
    g.beginPath();
    g.rect(0, 0, sceneWidth, H);
    g.clip();
    haze(
      g,
      211,
      119,
      188,
      131,
      '#ffdda4',
      0.048 + 0.022 * sin(t * 0.59) + 0.2 * a * clamp(1 - Math.hypot((x - 200) / 546, (y - 120) / 300)),
    );
    fog(-43 + 6 * sin(0.23 * t) + dx * 32, 41 + 1.3 * cos(0.39 * t) + dy * 7, 446, 0.58 + 0.12 * a);
    fog(
      913 - 4 * cos(0.35 * t) + dx * 16,
      172 + 1.3 * sin(0.42 * t) + dy * 6,
      381,
      0.28 + 0.21 * a,
      true,
    );
    fog(-47 + 6 * cos(0.19 * t) + dx * 39, 302 + dy * 10, 426, 0.29 + 0.19 * a);
    if (a > 0.01 && y < 423)
      fog(x - 188 + dx * 8, y - 67 + dy * 8, 365, 0.55 * a * clamp((429 - y) / 128));
    gleam(t, a);
    const fade = fx.inside ? 1 : clamp(1 - (t - fx.leave) / 0.33);
    g.save();
    g.clip(channel);
    for (const o of fx.wakes) ripple(o, fade);
    g.restore();
    if (fx.hit > 0.018) gild(foam, 0.4 + (0.48 * x) / 835, 0.84, 0.97 * fx.hit);
    if (a > 0.008) goldenWind(x, y, a * (y > 300 ? 0.57 : 1));
    paintLayer(vessel);
    restingWater(t, a);
    fog(89 + 5.3 * sin(0.29 * t) + dx * 33, 745 + sin(0.59 * t) * 1.43 + dy * 11, 724, 0.67 + 0.15 * a);
    g.restore();
  }

  // All layers and pointer hits share the same artwork-to-canvas transform.
  function resize() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const density = Math.min(2560 / width, Math.max(1.15, window.devicePixelRatio));
    const pixelWidth = Math.round(width * density);
    const pixelHeight = Math.round(height * density);
    const desktop = window.matchMedia('(min-width: 1024px)').matches;
    needsSize = false;
    if (desktopLayout === desktop && canvas.width === pixelWidth && canvas.height === pixelHeight) return;
    desktopLayout = desktop;
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
    const wide = canvas.width / canvas.height >= W / H;
    if (desktop) {
      scale = canvas.height / H;
      left = wide ? 0 : Math.round((canvas.width - W * scale) * 0.22);
      top = 0;
    } else {
      scale = Math.max(canvas.width / 1180, canvas.height / H);
      left = (canvas.width - 1180 * scale) / 2;
      top = (canvas.height - H * scale) * 0.6;
    }
    const scenePixels = Math.min(canvas.width, Math.ceil(left + sceneWidth * scale));
    for (const plane of [floor, vessel]) {
      plane.width = plane === floor ? canvas.width : scenePixels;
      plane.height = canvas.height;
      const b = plane.getContext('2d');
      if (!b) continue;
      if (plane === floor && desktop && wide) {
        b.fillStyle = paper;
        b.fillRect(0, 0, plane.width, plane.height);
      }
      b.setTransform(scale, 0, 0, scale, left, top);
      b.imageSmoothingQuality = 'high';
      if (plane === floor) {
        b.drawImage(landscape, 0, 0, W, H);
        if (desktop && wide) {
          const edge = b.createLinearGradient(W - 140, 0, W, 0);
          edge.addColorStop(0, paper + '00');
          edge.addColorStop(1, paper);
          b.fillStyle = edge;
          b.fillRect(W - 140, 0, 140, H);
        }
      } else {
        anchor(b);
        drawCrane(b, 419, 97, 106, 5.02, 0, -1);
        drawCrane(b, 508, 155, 70, 5.7, 0, -1);
      }
    }
    paint(true);
  }

  function pointer(event: PointerEvent) {
    if (!canPaint() || needsSize || media.matches) return;
    // Moving the mouse away from a focused input must not restart the scene.
    if (props.frozen && event.type !== 'pointerdown') return;
    const box = canvas.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (((event.clientX - box.left) * canvas.width) / box.width - left) / scale;
    const y = (((event.clientY - box.top) * canvas.height) / box.height - top) / scale;
    if (x > sceneWidth) {
      quiet();
      return;
    }
    if (props.frozen) emit('explore');
    breeze(x, y);
  }

  function canPaint() {
    return ready && visible && !document.hidden;
  }
  function running() {
    return canPaint() && !needsSize && !props.frozen && !media.matches;
  }
  function tick(now: number) {
    frame = 0;
    if (!running()) return;
    const gap = now - last;
    if (gap >= ((fx.inside && t - fx.last < 1.75) || fx.pressure > 0.006 ? 16 : 49)) {
      last = now;
      const dt = Math.min(0.076, gap * 0.001);
      t += dt;
      adjust(dt);
      paint();
    }
    frame = requestAnimationFrame(tick);
  }
  function sync() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (needsSize && canPaint()) resize();
    if (!running()) {
      // Keep the last frame on screen. Do not draw it again on input focus.
      fx = stillAir();
    } else {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  const sizeObserver = new ResizeObserver(() => {
    needsSize = true;
    sync();
  });
  const visibilityObserver = new IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (entry && visible !== entry.isIntersecting) {
      visible = entry.isIntersecting;
      sync();
    }
  });
  sizeObserver.observe(canvas);
  visibilityObserver.observe(canvas);
  const stop = watch(() => props.frozen, sync, { flush: 'sync' });
  const events = new AbortController();
  const options = { passive: true, signal: events.signal };
  media.addEventListener('change', sync, options);
  document.addEventListener('visibilitychange', sync, options);
  window.addEventListener('blur', quiet, options);
  canvas.addEventListener('pointermove', pointer, options);
  canvas.addEventListener('pointerdown', pointer, options);
  canvas.addEventListener(
    'pointerleave',
    (event) => {
      if (event.pointerType !== 'touch') quiet();
    },
    options,
  );
  canvas.addEventListener('pointercancel', quiet, options);
  const pending = new Set([landscape, ship, mist]);
  function settled(this: HTMLImageElement) {
    if (!pending.delete(this) || pending.size || !landscape.naturalWidth) return;
    ready = true;
    sync();
  }
  for (const image of pending) {
    image.decoding = 'async';
    image.addEventListener('load', settled, options);
    image.addEventListener('error', settled, options);
  }
  landscape.src = loginCloudScroll;
  ship.src = loginCloudShip;
  mist.src = loginCloudMist;
  return () => {
    ready = false;
    stop();
    events.abort();
    sizeObserver.disconnect();
    visibilityObserver.disconnect();
    cancelAnimationFrame(frame);
  };
}
</script>

<template>
  <div class="painting relative h-[clamp(168px,42vw,260px)] lg:absolute lg:inset-0 lg:h-auto">
    <canvas ref="picture" role="img" :aria-label="label" class="block h-full w-full" />
  </div>
</template>

<style scoped>
.painting::after {
  content: '';
  position: absolute;
  inset: 0;
  pointer-events: none;
  background: linear-gradient(transparent 78%, var(--paper));
}
:where(.dark, [data-theme='dark']) .painting canvas {
  filter: brightness(0.45) saturate(0.85);
}
@container (min-width: 1024px) {
  .painting::after {
    background: radial-gradient(ellipse 25% 80% at 80% 50%, rgb(255 250 240 / 45%) 50%, transparent);
  }
  :where(.dark, [data-theme='dark']) .painting::after {
    background: linear-gradient(
      90deg,
      transparent min(42%, 95svh),
      rgb(25 20 17 / 90%) min(66%, 150svh),
      rgb(25 20 17 / 94%)
    );
  }
}
</style>
