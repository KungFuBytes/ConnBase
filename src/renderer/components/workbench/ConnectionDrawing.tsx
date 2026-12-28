/** Exploded view of a three-layer interface module, drawn in a 2:1 isometric projection. */
export function ConnectionDrawing() {
  return <svg className="cb-drawing" viewBox="0 0 430 300" fill="none" aria-hidden="true"
    strokeWidth="1.1" strokeLinejoin="round" strokeLinecap="round">
    <defs>
      <pattern id="cb-hatch" width="4" height="4" patternUnits="userSpaceOnUse">
        <path d="M0 4 4 0" stroke="currentColor" strokeWidth=".7" opacity=".3"/>
      </pattern>
      <g id="cb-module">
        <path d="M-100 0v18q0 3 5 5l89 44q6 3 12 0l89-44q5-2 5-5V0" fill="var(--face)" stroke="currentColor"/>
        <path d="M0 51v17q3 0 6-1l89-44q5-2 5-5V0Z" fill="var(--edge)" stroke="none"/>
        <path d="M0 51v17m0 0q3 0 6-1l89-44q5-2 5-5V0" stroke="currentColor"/>
        <path d="M-96-4l90-45q6-3 12 0L96-4Q104 0 96 4L6 49q-6 3-12 0L-96 4Q-104 0-96-4Z" fill="var(--top)" stroke="currentColor"/>
        <g transform="matrix(1 .5 0 1 -100 0)" stroke="var(--detail)">
          <rect x="12" y="6" width="23" height="8" rx="1"/>
          <path d="M15 10h17m-17 2h17" strokeWidth="1.5"/>
          <path d="M67 8v5m4-5v5m4-5v5m4-5v5m4-5v5m4-5v5" strokeWidth="1.7"/>
          <circle cx="46" cy="10.5" r="1.5" fill="var(--lamp)" stroke="none"/>
          <circle cx="52" cy="10.5" r="1.5" fill="var(--lamp)" stroke="none"/>
        </g>
        <g transform="matrix(1 -.5 0 1 0 50)" stroke="var(--detail)">
          <path d="M12 11h6m5 0h6m5 0h6m5 0h6" strokeWidth="2.6"/>
          <rect x="73" y="7" width="13" height="7" rx="1"/>
        </g>
      </g>
      <g id="cb-mark"><path d="M-4 0h8M0-4v8"/></g>
      <g id="cb-contact">
        <path d="m-13 0 13-6.5L13 0v5L0 12-13 5Z" fill="var(--cb-surface)" stroke="currentColor"/>
        <path d="m-13 0 13 6.5L13 0M0 6.5V12" stroke="currentColor"/>
        <path d="m-5 0 5-2.5L5 0 0 2.5Z" fill="currentColor"/>
      </g>
    </defs>
    <g stroke="currentColor" opacity=".44">
      <path d="M23 152 277 25M150 281l253-126M34 156l243 121M167 24l233 117" strokeDasharray="2 5"/>
      <use href="#cb-mark" x="66" y="130"/><use href="#cb-mark" x="365" y="174"/>
      <use href="#cb-mark" x="166" y="156"/><use href="#cb-mark" x="344" y="61"/>
      <path d="M116 84v133m198-133v133M215 32v219" strokeDasharray="3 5"/>
    </g>
    <path d="m113 219 102-51 102 51-102 51Z" fill="url(#cb-hatch)"/>
    <g stroke="currentColor">
      <path d="M167 236 94 272H51M273 232l45 23h57M152 66 96 38H59" strokeDasharray="3 4" opacity=".6"/>
      <use href="#cb-mark" x="51" y="272"/><use href="#cb-mark" x="375" y="255"/><use href="#cb-mark" x="59" y="38"/>
    </g>
    <g className="cb-drawing-signal">
      <path d="M133 153 61 189v27M302 132l64-32V75m-240 34L88 90H49M311 163l61 31h31" stroke="currentColor" strokeWidth="1.5"/>
      <use href="#cb-contact" x="61" y="213"/><use href="#cb-contact" x="366" y="72"/>
      <circle cx="49" cy="90" r="3.5" fill="var(--top)" stroke="currentColor"/>
      <circle cx="403" cy="194" r="3.5" fill="currentColor"/>
    </g>
    <use href="#cb-module" x="215" y="196"/>
    <g stroke="currentColor" opacity=".55" strokeDasharray="2 4">
      <path d="M133 147v50m164-50v50m-82-39v77"/>
    </g>
    <g className="cb-drawing-chip">
      <use href="#cb-module" x="215" y="139"/>
      <path d="M136 140 215 101l79 39-79 39Z" stroke="var(--detail)" opacity=".66"/>
    </g>
    <path d="M133 86v54m164-54v54m-82-28v70" stroke="currentColor" opacity=".6" strokeDasharray="2 4"/>
    <use href="#cb-module" x="215" y="81"/>
    <g transform="translate(215 81) scale(1 .56)" fill="var(--lamp)">
      <path d="M0-36 34-17 20-9 0-20-20-9V8l-14-8v-17ZM-34 0l14 9L0 20l20-11 14 8L0 36l-34-19Z"/>
      <path d="M-11 0 0-7 11 0 0 7Z"/>
    </g>
    <g stroke="currentColor" opacity=".7">
      {[[-80,0],[80,0],[0,-39],[0,39]].map(([x,y])=><ellipse key={x+'-'+y} rx="3.4" ry="1.7" cx={215+x} cy={81+y}/>)}
    </g>
  </svg>;
}
