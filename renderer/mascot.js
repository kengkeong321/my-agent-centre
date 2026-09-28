// The agent character: one SVG robot whose pose, prop, eyes and colors come from data attributes,
// so a state change is an attribute update and running animations are never rebuilt.
(function () {
  const NS = 'http://www.w3.org/2000/svg';

  const TEMPLATE = `
    <ellipse class="m-shadow" cx="60" cy="127" rx="30" ry="4.5"/>
    <circle class="m-ring" cx="60" cy="68" r="54"/>
    <g class="m-bot">
      <line class="m-antenna" x1="60" y1="13" x2="60" y2="25"/>
      <circle class="m-antenna-tip" cx="60" cy="11" r="5"/>
      <g class="m-arm m-arm-l"><rect x="15" y="74" width="12" height="30" rx="6"/></g>
      <g class="m-leg"><rect x="43" y="106" width="13" height="16" rx="5"/><rect x="64" y="106" width="13" height="16" rx="5"/></g>
      <rect class="m-torso" x="29" y="70" width="62" height="42" rx="15"/>
      <rect class="m-belly" x="47" y="83" width="26" height="14" rx="6"/>
      <g class="m-arm m-arm-r"><rect x="93" y="74" width="12" height="30" rx="6"/></g>
      <rect class="m-head" x="21" y="24" width="78" height="52" rx="20"/>
      <rect class="m-face" x="31" y="33" width="58" height="34" rx="12"/>
      <g class="m-eyes m-eyes-open"><circle cx="48" cy="49" r="5.2"/><circle cx="72" cy="49" r="5.2"/></g>
      <g class="m-eyes m-eyes-closed"><path d="M42 50 q6 5 12 0 M66 50 q6 5 12 0"/></g>
      <g class="m-eyes m-eyes-happy"><path d="M42 52 q6 -9 12 0 M66 52 q6 -9 12 0"/></g>
      <g class="m-eyes m-eyes-x"><path d="M44 45 l8 8 M52 45 l-8 8 M68 45 l8 8 M76 45 l-8 8"/></g>
      <path class="m-mouth" d="M54 59 q6 4 12 0"/>
    </g>
    <g class="m-props">
      <g class="m-prop p-book">
        <rect class="p-fill" x="35" y="80" width="50" height="31" rx="3"/>
        <rect class="p-paper" x="38" y="82" width="21" height="27" rx="1.5"/>
        <rect class="p-paper p-page" x="61" y="82" width="21" height="27" rx="1.5"/>
        <path class="p-ink" d="M41 88h15M41 93h15M41 98h11M64 88h15M64 93h15M64 98h11"/>
      </g>
      <g class="m-prop p-magnifier">
        <circle class="p-glass" cx="101" cy="64" r="11"/>
        <line class="p-stroke p-thick" x1="109" y1="72" x2="117" y2="82"/>
      </g>
      <g class="m-prop p-wrench">
        <path class="p-fill" d="M96 104 l14 -26 a8 8 0 1 1 7 4 l-14 26 z"/>
        <circle class="p-hole" cx="114" cy="75" r="3"/>
      </g>
      <g class="m-prop p-laptop">
        <rect class="p-fill" x="34" y="86" width="52" height="24" rx="3"/>
        <rect class="p-screen" x="38" y="89" width="44" height="18" rx="2"/>
        <path class="p-code" d="M42 94h14M42 99h22M42 104h9"/>
        <rect class="p-fill" x="28" y="110" width="64" height="5" rx="2.5"/>
      </g>
      <g class="m-prop p-gear">
        <circle class="p-teeth" cx="103" cy="22" r="11"/>
        <circle class="p-fill" cx="103" cy="22" r="8"/>
        <circle class="p-hole" cx="103" cy="22" r="3.2"/>
      </g>
      <g class="m-prop p-flask">
        <path class="p-glass" d="M100 70 h10 v10 l8 18 a4 4 0 0 1 -4 5 h-18 a4 4 0 0 1 -4 -5 l8 -18 z"/>
        <path class="p-fill" d="M95 92 h20 l3 6 a4 4 0 0 1 -4 5 h-18 a4 4 0 0 1 -4 -5 z"/>
        <circle class="p-bubble b1" cx="103" cy="90" r="2"/><circle class="p-bubble b2" cx="108" cy="92" r="1.6"/><circle class="p-bubble b3" cx="105" cy="94" r="1.3"/>
      </g>
      <g class="m-prop p-branch">
        <path class="p-stroke" d="M100 8 v28 M100 20 q14 0 14 -10"/>
        <circle class="p-fill" cx="100" cy="8" r="4"/><circle class="p-fill" cx="100" cy="36" r="4"/><circle class="p-fill" cx="114" cy="10" r="4"/>
      </g>
      <g class="m-prop p-dots">
        <circle class="p-cloud" cx="98" cy="14" r="13"/>
        <circle class="p-cloud" cx="86" cy="30" r="3.5"/>
        <circle class="p-dot d1" cx="92" cy="14" r="2.4"/><circle class="p-dot d2" cx="98" cy="14" r="2.4"/><circle class="p-dot d3" cx="104" cy="14" r="2.4"/>
      </g>
      <g class="m-prop p-speech">
        <path class="p-cloud" d="M84 4 h30 a6 6 0 0 1 6 6 v14 a6 6 0 0 1 -6 6 h-18 l-8 7 v-7 h-4 a6 6 0 0 1 -6 -6 v-14 a6 6 0 0 1 6 -6z"/>
        <path class="p-ink" d="M89 13h22M89 20h14"/>
      </g>
      <g class="m-prop p-arrow">
        <path class="p-stroke p-thick" d="M104 88 l12 14 M116 102 h-10 M116 102 v-10"/>
      </g>
      <g class="m-prop p-hand">
        <circle class="p-fill" cx="104" cy="16" r="12"/>
        <path class="p-ink-strong" d="M104 9 v9 M104 22 v1"/>
      </g>
      <g class="m-prop p-zzz">
        <text class="p-text z1" x="94" y="30">z</text><text class="p-text z2" x="102" y="20">Z</text><text class="p-text z3" x="111" y="10">z</text>
      </g>
      <g class="m-prop p-check">
        <circle class="p-fill" cx="104" cy="16" r="12"/>
        <path class="p-ink-strong" d="M98 16 l4 4 l8 -8"/>
      </g>
      <g class="m-prop p-alert">
        <path class="p-fill" d="M104 3 l13 23 h-26 z"/>
        <path class="p-ink-strong" d="M104 11 v7 M104 22 v0.5"/>
      </g>
      <g class="m-prop p-plug">
        <rect class="p-fill" x="98" y="88" width="16" height="12" rx="3"/>
        <path class="p-stroke" d="M102 88 v-6 M110 88 v-6 M106 100 v10"/>
      </g>
      <g class="m-prop p-clipboard">
        <rect class="p-fill" x="38" y="80" width="44" height="32" rx="4"/>
        <rect class="p-paper" x="42" y="85" width="36" height="24" rx="2"/>
        <rect class="p-fill" x="52" y="77" width="16" height="7" rx="2"/>
        <path class="p-ink" d="M46 92h26M46 98h20M46 104h14"/>
      </g>
      <text class="m-prop p-emoji" x="103" y="27" text-anchor="middle"></text>
    </g>`;

  const BUILTIN_PROPS = new Set(['book', 'magnifier', 'wrench', 'laptop', 'gear', 'flask', 'branch', 'dots', 'speech', 'arrow', 'hand', 'zzz', 'check', 'alert', 'plug', 'clipboard']);

  function create(size) {
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 120 132');
    svg.setAttribute('class', `mascot ${size === 'compact' ? 'mascot-compact' : ''}`);
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = TEMPLATE;
    return svg;
  }

  function setAttr(el, k, v) {
    if (el.getAttribute(k) !== v) el.setAttribute(k, v);
  }

  // look = { state, bodyColor, stateDef }
  function update(svg, look) {
    const def = look.stateDef || {};
    let prop = def.prop || 'dots';
    let emoji = '';
    if (prop.startsWith('emoji:')) { emoji = prop.slice(6); prop = 'emoji'; }
    else if (!BUILTIN_PROPS.has(prop)) prop = 'dots';
    setAttr(svg, 'data-state', look.state);
    setAttr(svg, 'data-prop', prop);
    setAttr(svg, 'data-anim', def.anim || 'bob');
    setAttr(svg, 'data-eyes', def.eyes || 'open');
    setAttr(svg, 'data-attention', def.attention ? '1' : '0');
    const style = `--body:${look.bodyColor};--accent:${def.color || '#868e96'}`;
    setAttr(svg, 'style', style);
    const t = svg.querySelector('.p-emoji');
    if (t.textContent !== emoji) t.textContent = emoji;
  }

  window.Mascot = { create, update };
})();
