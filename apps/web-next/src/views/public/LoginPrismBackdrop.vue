<template>
  <div aria-hidden="true" class="prism pointer-events-none absolute inset-0 -z-10 overflow-hidden">
    <svg class="size-full motion-safe:origin-center" viewBox="0 0 1600 900" preserveAspectRatio="none">
      <defs>
        <linearGradient id="prism-face" gradientUnits="userSpaceOnUse" x1="125" y1="400" x2="342" y2="507">
          <stop offset="0%" stop-color="var(--glass)" stop-opacity="0" />
          <stop offset="16%" stop-color="var(--sky)" stop-opacity=".18" />
          <stop offset="60%" stop-color="var(--lilac)" stop-opacity=".44" />
          <stop offset="86%" stop-color="var(--sky)" stop-opacity=".6" />
          <stop offset="98%" stop-color="var(--blue)" stop-opacity=".78" />
          <stop offset="100%" stop-color="var(--glass)" />
        </linearGradient>
        <linearGradient id="prism-side" gradientUnits="userSpaceOnUse" x1="275" y1="505" x2="301" y2="518">
          <stop offset="0%" stop-color="var(--glass)" />
          <stop offset="4%" stop-color="var(--violet)" stop-opacity=".72" />
          <stop offset="14%" stop-color="var(--lavender)" stop-opacity=".58" />
          <stop offset="49%" stop-color="var(--glass)" stop-opacity=".65" />
          <stop offset="90%" stop-color="var(--mint)" stop-opacity=".56" />
          <stop offset="100%" stop-color="var(--cyan)" stop-opacity=".55" />
        </linearGradient>
        <linearGradient id="prism-top" gradientUnits="userSpaceOnUse" x1="224" y1="175" x2="344" y2="314">
          <stop offset="0%" stop-color="var(--glass)" stop-opacity=".3" />
          <stop offset="56%" stop-color="var(--mint)" stop-opacity=".56" />
          <stop offset="89%" stop-color="var(--frost)" />
          <stop offset="100%" stop-color="var(--glass)" />
        </linearGradient>
        <linearGradient id="prism-edge" gradientUnits="userSpaceOnUse" x1="410" y1="248" x2="102" y2="871">
          <stop offset="0%" stop-color="var(--violet)" stop-opacity=".55" />
          <stop offset="18%" stop-color="var(--glass)" />
          <stop offset="32%" stop-color="var(--cyan)" />
          <stop offset="50%" stop-color="var(--cobalt)" stop-opacity=".44" />
          <stop offset="71%" stop-color="var(--glass)" />
          <stop offset="100%" stop-color="var(--violet)" stop-opacity=".1" />
        </linearGradient>
        <linearGradient id="prism-cross" gradientUnits="userSpaceOnUse" x1="80" y1="424" x2="185" y2="646">
          <stop offset="0%" stop-color="var(--glass)" stop-opacity=".12" />
          <stop offset="42%" stop-color="var(--glass)" stop-opacity=".7" />
          <stop offset="65%" stop-color="var(--sky)" stop-opacity=".58" />
          <stop offset="93%" stop-color="var(--iris)" stop-opacity=".5" />
          <stop offset="100%" stop-color="var(--glass)" stop-opacity=".95" />
        </linearGradient>
        <linearGradient id="prism-end" gradientUnits="userSpaceOnUse" x1="220" y1="609" x2="220" y2="864">
          <stop offset="0%" stop-color="var(--gs-bg)" stop-opacity="0" />
          <stop offset="100%" stop-color="var(--gs-bg)" />
        </linearGradient>
        <radialGradient id="prism-halo">
          <stop stop-color="var(--sky)" stop-opacity=".58"/>
          <stop offset="1" stop-color="var(--gs-bg)" stop-opacity="0"/>
        </radialGradient>
        <g id="prism-wing">
          <ellipse cx="134" cy="486" rx="465" ry="403" fill="url(#prism-halo)"/>
          <g fill="none" stroke="var(--orbit)" stroke-width=".8" opacity=".34" transform="rotate(-31 57 492)">
            <ellipse v-for="radius in [134, 217, 280, 316, 328]" :key="radius" cx="57" cy="492" :rx="radius" ry="328" />
          </g>
          <g transform="translate(-83 -56)" opacity=".56">
            <path d="M-155 869 187 178 401 249 86 887Z" fill="url(#prism-face)" stroke="var(--rim)"/>
            <path d="M401 249 415 261 104 891H86Z" fill="url(#prism-side)"/>
          </g>
          <path d="M-155 869 187 178 401 249 86 887Z" fill="url(#prism-face)" stroke="var(--rim-light)"/>
          <path d="M187 178 230 157 444 228 401 249Z" fill="url(#prism-top)" stroke="var(--rim-light)"/>
          <path d="M401 249 444 228 129 866 86 887Z" fill="url(#prism-side)" stroke="url(#prism-edge)"/>
          <path d="M187 178 401 249 86 887M401 249 444 228" stroke="var(--rim-light)" stroke-width="2" fill="none"/>
          <path d="M230 157 444 228 129 866M397 251 82 889" stroke="url(#prism-edge)" fill="none"/>
          <path d="M-91 499 313 326 225 504 -53 623Z" fill="url(#prism-cross)" stroke="var(--rim-light)"/>
          <path d="M313 326 327 336 239 515 225 504Z" fill="url(#prism-side)" stroke="var(--rim-light)"/>
          <path d="M225 504 239 515 -60 643 -53 623Z" fill="url(#prism-top)" stroke="var(--rim-light)"/>
          <path d="M-60 643 239 515 327 336" stroke="url(#prism-edge)" fill="none"/>
          <rect y="609" width="520" height="355" fill="url(#prism-end)"/>
        </g>
      </defs>
      <use href="#prism-wing"/>
      <use href="#prism-wing" transform="translate(1600 920) rotate(180)"/>
      <path
        d="M475 210.5h11m-5.5-5.5v11 M1115 210.5h11m-5.5-5.5v11 M475 690.5h11m-5.5-5.5v11 M1115 690.5h11m-5.5-5.5v11
           M395 450.5h11m-5.5-5.5v11 M1195 450.5h11m-5.5-5.5v11 M795 130.5h11m-5.5-5.5v11 M795 770.5h11m-5.5-5.5v11"
        stroke="var(--tick)"
      />
    </svg>
  </div>
</template>

<style scoped>
.prism {
  --glass: #ffffff;
  --sky: #dceeff;
  --lilac: #e9ddff;
  --blue: #b9dcff;
  --violet: #a5a0ff;
  --lavender: #d1c7ff;
  --mint: #d9f8e8;
  --cyan: #7dd3fc;
  --frost: #e3efff;
  --cobalt: #2563eb;
  --iris: #c7c0ff;
  --orbit: #94b6db;
  --rim: #dae9fc;
  --rim-light: white;
  --tick: #cbd5e1;
  --grid: #18181b09;
}

:where(.dark, [data-theme='dark']) .prism {
  --glass: #171b26;
  --sky: #1e2538;
  --lilac: #30304a;
  --blue: #314469;
  --violet: #a5a0ff80;
  --lavender: #514d78;
  --mint: #254356;
  --cyan: #38bdf88c;
  --frost: #273249;
  --cobalt: #3b82f6;
  --iris: #44416b;
  --orbit: #495674;
  --rim: #384463;
  --rim-light: #a5a0ff38;
  --tick: #48536a;
  --grid: rgb(255 255 255 / 4%);
}

.prism::after {
  content: '';
  position: absolute;
  inset: 0;
  background-image: linear-gradient(90deg, var(--grid) 1px, transparent 1px),
    linear-gradient(var(--grid) 1px, transparent 1px);
  background-size: 5% 8.888889%;
  background-position: 0 6.09756%;
  mask-image: radial-gradient(ellipse 68% 59%, black 28%, transparent 93%);
}

@media (prefers-reduced-motion: no-preference) {
  .prism svg {
    animation: prism-settle 2.8s ease-out both;
  }
}

@keyframes prism-settle {
  from { opacity: 0.82; transform: scale(1.012); }
  to { opacity: 1; transform: scale(1); }
}
</style>
