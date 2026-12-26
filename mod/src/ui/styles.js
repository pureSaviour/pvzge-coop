export const STYLES = `
:host { all: initial; }
* { box-sizing: border-box; }
.layer { position: fixed; inset: 0; pointer-events: none; font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif; color: #fff8e1; }
.layer > * { pointer-events: auto; }
.layer-effects > * { pointer-events: none; }
button { font: inherit; cursor: pointer; border: 0; }
input { font: inherit; }

/* ---------- menu entry ---------- */
.entry { position: fixed; display: flex; align-items: center; gap: 6px; padding: 6px 14px 6px 10px; border-radius: 22px;
  background: linear-gradient(#7cb342, #4e7d1e); border: 3px solid #2e4a10; color: #fff; font-weight: 700; font-size: 15px;
  text-shadow: 0 1px 0 #2e4a10; box-shadow: 0 3px 0 #2e4a10, 0 4px 10px rgba(0,0,0,.4); }
.entry:hover { filter: brightness(1.1); }
.entry:active { transform: translateY(2px); box-shadow: 0 1px 0 #2e4a10; }
.entry .swords { font-size: 18px; }

/* ---------- screens ---------- */
.backdrop { position: fixed; inset: 0; background: rgba(20, 16, 8, .62); display: flex; align-items: center; justify-content: center; }
.panel { width: min(760px, 92vw); max-height: 88vh; overflow: auto; background: #5b3a1e; border: 5px solid #2f1d0c; border-radius: 16px;
  box-shadow: inset 0 0 0 3px #8a5a2b, 0 10px 40px rgba(0,0,0,.6); padding: 18px 22px 20px; }
.panel h1 { margin: 0 0 4px; font-size: 26px; color: #ffe082; text-shadow: 0 2px 0 #2f1d0c; display: flex; align-items: center; gap: 10px; }
.panel h1 .close { margin-left: auto; background: #8d2a1a; color: #fff; width: 34px; height: 34px; border-radius: 50%; font-size: 18px; }
.panel h2 { margin: 16px 0 8px; font-size: 17px; color: #ffcc80; }
.sub { color: #e6cfa8; font-size: 13px; margin-bottom: 12px; }
.row { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.grow { flex: 1; }
.btn { padding: 9px 18px; border-radius: 10px; background: linear-gradient(#8bc34a, #5a8f23); color: #fff; font-weight: 700;
  border: 2px solid #2e4a10; box-shadow: 0 3px 0 #2e4a10; text-shadow: 0 1px 0 #2e4a10; }
.btn:active { transform: translateY(2px); box-shadow: 0 1px 0 #2e4a10; }
.btn.secondary { background: linear-gradient(#bfa27a, #8a6a43); border-color: #4a3419; box-shadow: 0 3px 0 #4a3419; }
.btn.danger { background: linear-gradient(#e57373, #b23c2e); border-color: #5c1a12; box-shadow: 0 3px 0 #5c1a12; }
.btn:disabled, .btn.disabled { filter: grayscale(.85) brightness(.75); cursor: not-allowed; }
.field { padding: 8px 12px; border-radius: 8px; border: 2px solid #2f1d0c; background: #fff8e1; color: #3e2a14; min-width: 0; }
.status { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; padding: 3px 10px; border-radius: 12px; background: rgba(0,0,0,.25); }
.dot { width: 9px; height: 9px; border-radius: 50%; background: #9e9e9e; }
.dot.ok { background: #8bc34a; } .dot.wait { background: #ffb300; } .dot.bad { background: #e53935; }
.notice { margin: 10px 0 0; padding: 8px 12px; border-radius: 8px; background: rgba(0,0,0,.3); font-size: 14px; }
.notice.error { background: rgba(183, 28, 28, .55); } .notice.warning { background: rgba(230, 120, 0, .45); }

.methods { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
.method { text-align: left; padding: 16px; border-radius: 12px; background: #7a5230; border: 3px solid #3d2610; color: #fff8e1; }
.method b { display: block; font-size: 19px; margin-bottom: 6px; color: #ffe082; }
.method span { font-size: 13px; color: #e6cfa8; }
.method:hover:not(.disabled) { background: #8d6239; }
.method.disabled { opacity: .55; cursor: not-allowed; }
.tag { font-size: 11px; padding: 1px 7px; border-radius: 8px; background: #3d2610; color: #ffcc80; margin-left: 6px; vertical-align: middle; }

.rooms { display: flex; flex-direction: column; gap: 8px; min-height: 60px; }
.room { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-radius: 10px; background: #7a5230; border: 2px solid #3d2610; }
.room .name { font-weight: 700; font-size: 16px; }
.room .meta { font-size: 12px; color: #e6cfa8; }
.empty { color: #d7bf98; font-size: 14px; padding: 12px; text-align: center; border: 2px dashed #8a6a43; border-radius: 10px; }

.versus { display: grid; grid-template-columns: 1fr auto 1fr; gap: 14px; align-items: stretch; margin-top: 8px; }
.seat { border-radius: 14px; padding: 14px; border: 3px solid #2f1d0c; min-height: 140px; display: flex; flex-direction: column; gap: 6px; align-items: center; justify-content: center; }
.seat.plant { background: linear-gradient(#689f38, #33691e); }
.seat.zombie { background: linear-gradient(#78909c, #455a64); }
.seat .side { font-size: 14px; opacity: .9; }
.seat .who { font-size: 20px; font-weight: 700; }
.seat .ready { font-size: 13px; padding: 2px 10px; border-radius: 10px; background: rgba(0,0,0,.3); }
.seat .ready.on { background: #ffd54f; color: #3e2a14; font-weight: 700; }
.seat .icon { font-size: 40px; }
.vs { align-self: center; font-size: 30px; font-weight: 900; color: #ffe082; text-shadow: 0 2px 0 #2f1d0c; }

.worlds { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.world { position: relative; padding: 14px 10px; border-radius: 12px; background: #7a5230; border: 3px solid #3d2610; color: #fff8e1; text-align: center; }
.world b { display: block; font-size: 16px; }
.world small { color: #e6cfa8; font-size: 11px; }
.world .extra { display: block; margin-top: 4px; font-size: 12px; color: #ffcc80; }
.world.selected { background: #9ccc65; color: #1b3a07; border-color: #33691e; box-shadow: 0 0 0 3px #ffe082; }
.world.selected small, .world.selected .extra { color: #2e4a10; }
.world.readonly { cursor: default; }

.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(118px, 1fr)); gap: 8px; }
.card { padding: 8px; border-radius: 10px; background: #607d8b; border: 3px solid #37474f; color: #fff; text-align: center; font-size: 13px; }
.card .cost { display: block; font-weight: 700; color: #ffcdd2; margin-top: 3px; }
.card .meta { display: block; font-size: 11px; opacity: .85; }
.card.picked { background: #c62828; border-color: #ffe082; }
.card.item { background: #6d4c41; border-color: #3e2723; }

/* ---------- in-match ---------- */
.banner { position: fixed; left: 50%; top: 16%; transform: translateX(-50%); max-width: 80vw; padding: 14px 22px; border-radius: 14px;
  background: rgba(47, 29, 12, .92); border: 3px solid #8a5a2b; font-size: 17px; text-align: center; line-height: 1.6; }
.banner b { color: #ffe082; }
.hint { position: fixed; left: 50%; top: 10px; transform: translateX(-50%); padding: 5px 16px; border-radius: 10px;
  background: rgba(47, 29, 12, .82); border: 2px solid #8a5a2b; font-size: 15px; color: #ffe082; pointer-events: none; white-space: nowrap; }
.timer .foe + .hint, .timer ~ .hint { top: 78px; }
.timer { position: fixed; left: 50%; top: 8px; transform: translateX(-50%); min-width: 210px; padding: 4px 14px 7px; border-radius: 12px;
  background: rgba(47, 29, 12, .85); border: 2px solid #8a5a2b; text-align: center; pointer-events: none; }
.timer .clock { font-size: 22px; font-weight: 900; color: #ffe082; letter-spacing: 1px; }
.timer .bar { height: 6px; border-radius: 3px; background: #3d2610; overflow: hidden; }
.timer .bar i { display: block; height: 100%; background: linear-gradient(90deg, #8bc34a, #ffd54f); }
.timer .foe { font-size: 12px; color: #e6cfa8; }
.timer .crisis { margin-top: 4px; padding: 2px 6px; background: #093743; border-radius: 6px;
  font-size: 15px; font-weight: 900; font-variant-numeric: tabular-nums; color: #92f5ff; }
.timer:has(.crisis) ~ .bot-lawn { top: 108px; }
.corner { position: fixed; right: 12px; top: 12px; display: flex; gap: 8px; }
.corner .btn { padding: 6px 12px; font-size: 13px; }
.lost { position: fixed; left: 50%; top: 64px; transform: translateX(-50%); padding: 6px 14px; border-radius: 10px; background: rgba(183,28,28,.85); font-size: 14px; }
.layer > .bot-lawn { position: fixed; top: 86px; left: 50%; transform: translateX(-50%); padding: 4px 9px;
  border-radius: 6px; background: rgba(47,29,12,.85); font-size: 12px; text-align: center; pointer-events: none; }

.zbar { position: fixed; left: 50%; bottom: 8px; transform: translateX(-50%); display: flex; gap: 8px; align-items: stretch;
  padding: 8px 10px; border-radius: 14px; background: rgba(38, 50, 56, .92); border: 3px solid #263238; max-width: 98vw; }
.purse { display: flex; flex-direction: column; justify-content: center; align-items: center; min-width: 86px; padding: 0 6px;
  border-right: 2px solid #455a64; }
.purse .big { font-size: 24px; font-weight: 900; color: #f8bbd0; }
.purse .small { font-size: 11px; color: #cfd8dc; }
.purse.energy .big { color: #b39ddb; }
.zcards { display: flex; gap: 6px; }
.zcard { position: relative; width: 74px; height: 92px; border-radius: 8px; background: linear-gradient(#90a4ae, #546e7a); border: 2px solid #263238;
  color: #fff; font-size: 12px; padding: 4px 3px; display: flex; flex-direction: column; justify-content: space-between; align-items: center; overflow: hidden; }
.zcard .nm { line-height: 1.15; text-align: center; word-break: break-all; }
.zcard .ic { font-size: 24px; }
.zcard .cs { font-weight: 900; color: #fce4ec; font-size: 14px; }
.zcard.item { background: linear-gradient(#a1887f, #5d4037); }
.zcard.sel { border-color: #ffe082; box-shadow: 0 0 0 3px #ffe082; transform: translateY(-4px); }
.zcard.poor .cs { color: #ef9a9a; }
.zcard .shade { position: absolute; left: 0; right: 0; bottom: 0; background: rgba(0,0,0,.62); pointer-events: none; }
.zcard .lock { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; background: rgba(0,0,0,.55); font-size: 13px; font-weight: 700; }
.zcard .key { position: absolute; left: 3px; top: 1px; font-size: 10px; opacity: .7; }
.layer > .scene-items { position: fixed; bottom: 10px; left: 12px; display: flex; gap: 5px; max-width: calc(100vw - 24px); pointer-events: none; }
.scene-items .zcard { pointer-events: auto; height: 76px; width: 69px; min-width: 0; padding: 2px; border-color: #a96b2d;
  background: linear-gradient(#693d21e8, #352011ef); box-shadow: 0 2px 5px #0009; }
.scene-items .zcard.sel { border-color: #ffe082; box-shadow: 0 0 0 2px #ffe082; transform: none; }
.scene-items .zcard .cs { font-size: 12px; line-height: 1.1; }
.zcard.item:has(.crisis-time) { border-color: #92f5ff; box-shadow: 0 0 6px #00c5df; }
.zcard .crisis-time { position: absolute; top: 1px; right: 1px; padding: 1px 4px; pointer-events: none;
  background: #063245; color: #b4fcff; border: 1px solid #67e9ff; border-radius: 6px;
  font-size: 13px; font-weight: 900; font-variant-numeric: tabular-nums; line-height: 1.15; }
.zcard:disabled { cursor: default; }
.zcard:disabled .cs { padding: 0 8px; border-radius: 7px; background: #251b33; color: #ffdc6e; }
.icon-gates, .icon-rift { position: relative; width: 42px; height: 34px; flex: none; }
.icon-gates::before, .icon-gates::after, .icon-rift::before { content: ""; position: absolute; inset: 3px 21px 2px 2px;
  border-radius: 50%; transform: skewX(-10deg); border: 2px solid #a5ffff; background: #0d3665;
  box-shadow: 0 0 0 2px #0c2641, inset 0 0 4px 2px #2cdfee, 0 0 6px #28dfff; }
.icon-gates::after { inset: 3px 1px 2px 22px; border-color: #fff4ae; background: #813510;
  box-shadow: 0 0 0 2px #512008, inset 0 0 4px 2px #ff9500, 0 0 6px #ff8500; }
.icon-rift::before { inset: 2px 8px; border-color: #ffd8ff; transform: rotate(32deg);
  background: radial-gradient(ellipse, #271145 17%, transparent 58%), repeating-conic-gradient(#5b218e, #d966f6 60deg, #fff 68deg, #57179d 90deg);
  box-shadow: 0 0 0 2px #311548, inset 0 0 4px 2px #9631ff, 0 0 6px #e572ff; }
.item-icon { display: block; width: 41px; height: 41px; flex: none; }

.catcher { position: fixed; cursor: crosshair; }
.zone { position: fixed; background: rgba(229, 57, 53, .16); border: 2px dashed rgba(255, 138, 128, .75); pointer-events: none; }
.hover { position: fixed; background: rgba(255, 235, 59, .35); border: 2px solid #ffeb3b; border-radius: 6px; pointer-events: none; }
.hover.bad { background: rgba(244, 67, 54, .35); border-color: #f44336; }
.layer-modern .gate { --glow: #dc93ff; --edge: #54247d; position: fixed; pointer-events: none;
  display: flex; align-items: end; justify-content: center; font-size: clamp(10px, 1.15vw, 17px); }
.gate.pair-1 { --glow: #5bffff; --edge: #073666; }
.gate.pair-2 { --glow: #ffcf52; --edge: #882819; }
.gate.pair-3 { --glow: #ff94c8; --edge: #761541; }
.gate:not(.native-rift)::before, .gate:not(.native-rift)::after { content: ""; position: absolute; inset: 1% 15% 9%;
  border-radius: 50%; transform: skewX(-6deg); border: .24em solid var(--glow);
  box-shadow: 0 0 0 .14em var(--edge), inset 0 0 0 .11em white, inset 0 0 1em .22em var(--glow), 0 0 .68em var(--glow);
  background: linear-gradient(115deg, transparent 15%, #ffffff38 32%, #120d394d 70%); }
.gate:not(.native-rift)::after { inset: 8% 22% 16%; border: .14em dashed white; box-shadow: none; background: none; }
.gate.pair-2::after { border-style: double; border-width: .23em; }
.gate.pair-3::after { border-style: dotted; border-width: .22em; }
.gate.pending::before { border-style: dashed; box-shadow: 0 0 .4em var(--edge); background: #14274470; }
.gate.pending::after { display: none; }
.gate span { position: relative; z-index: 1; padding: 0 .36em; background: var(--edge); white-space: nowrap;
  color: var(--glow); border: .12em solid var(--glow); border-radius: 1em; font-weight: 900; line-height: 1.36; }
.gate small { color: white; margin-left: .32em; font-size: .85em; font-variant-numeric: tabular-nums; }
.gate.rift, .gate.native-rift { align-items: start; }
.storm { position: fixed; pointer-events: none; border-radius: 50%;
  background: radial-gradient(circle, rgba(237, 201, 140, .95) 0%, rgba(214, 170, 100, .75) 45%, rgba(190, 150, 90, 0) 72%);
  filter: blur(2px); }
.decay-drop { position: fixed; transform: translate(-50%, -50%); pointer-events: none; }
.decay-drop::before { content: ""; position: absolute; inset: 28% 5%; border-radius: 50%;
  border: 2px solid #dfff80; background: radial-gradient(ellipse, #efff73a8 8%, #84ee2555 50%, #3da11bd9 78%);
  box-shadow: 0 0 0 2px #266400bf, 0 0 14px 3px #adff20ab; }
.decay-ray { position: absolute; left: 24%; bottom: 50%; width: 52%;
  background: linear-gradient(90deg, transparent, #a7ff2866 27%, #f2ffae8c 50%, #a7ff2866 73%, transparent);
  clip-path: polygon(22% 0,78% 0,100% 100%,0 100%); }
.decay-orb { position: absolute; top: 50%; left: 50%; width: 80%; aspect-ratio: 1; border-radius: 50%; padding: 0;
  background: radial-gradient(circle, #fcff75 25%, #90f429 46%, #207204 51%, transparent 53%);
  filter: drop-shadow(0 0 6px #bdff31) drop-shadow(0 0 2px #2c7c0d); }
.decay-orb.with-art { background: transparent; }
.decay-orb canvas { display: block; width: 100%; height: 100%; pointer-events: none; }
button.decay-orb:enabled { pointer-events: auto; touch-action: none; }
button.decay-orb:enabled:is(:hover,:focus-visible) { filter: brightness(1.2) drop-shadow(0 0 7px #ffff9b); }
.decay-drop:has(button:hover)::before { border-color: white; box-shadow: 0 0 4px 3px #eaff64, 0 0 16px 5px #5ff100; }
.decay-burst { position: fixed; pointer-events: none; border-radius: 22%;
  background: radial-gradient(ellipse, #fffed4 15%, #d8ff3a 36%, #58db06ca 57%, transparent 70%);
  box-shadow: inset 0 0 10px 3px #d6ff55; }
.decay-reward { position: fixed; display: grid; place-items: center; pointer-events: none; white-space: nowrap;
  font-size: clamp(13px, 1.4vw, 24px); font-weight: 900; color: #ebff81; text-shadow: 0 2px 2px #164206, 0 0 5px #164206; }
.cannon-impact { position: fixed; pointer-events: none; border-radius: 50%;
  background: radial-gradient(circle, #fff7d2 8%, #ffd358 28%, #f17b2c 47%, #694331b8 57%, transparent 71%); }
.cannon-target { position: fixed; pointer-events: none; background:
  radial-gradient(closest-side, transparent 68%, #ff3027 70% 82%, transparent 84%),
  linear-gradient(#ff3027,#ff3027) center/4% 100% no-repeat, linear-gradient(#ff3027,#ff3027) center/100% 4% no-repeat; }
.cannon-rocket { position: absolute; left: 29%; width: 42%; height: 125%; bottom: 50%;
  box-sizing: border-box; border: 3px solid #231e20; border-radius: 25% 25% 50% 50%;
  background: linear-gradient(90deg,#161923aa,transparent 30%,#ffffff65 65%,#10101955),
    linear-gradient(#444855 27%,#ffd14a 28% 55%,#525662 56% 80%,#25242c 81%); }
.cannon-rocket::before { content: ""; position: absolute; bottom: 100%; left: 10%; width: 80%; height: 65%;
  background: linear-gradient(#ef401000,#ff9b16 65%,#fff898); clip-path: polygon(50% 0,100% 100%,0 100%); }
.item-menu-dismiss { position: fixed; inset: 0; }
.item-menu { position: fixed; box-sizing: border-box; display: grid; gap: 5px; padding: 9px; max-height: 82vh;
  overflow: auto; background: #513119; border: 2px solid #bc813e; border-radius: 11px; box-shadow: 0 4px 14px #1b0d08b3; }
.item-menu-title { font-weight: bold; color: #ffdf91; padding: 0 4px 3px; }
.item-menu-title small { color: #f3ca83; font-weight: normal; }
.item-menu button { display: flex; justify-content: space-between; align-items: center; gap: 6px; width: 100%;
  padding: 6px 8px; border: 1px solid #a3713c; border-radius: 6px; background: #784d29; color: #fff5ce;
  font: inherit; font-weight: 600; text-align: left; cursor: pointer; }
.item-menu button small { color: #ffe3a1; white-space: nowrap; }
.item-menu button:hover:not(:disabled), .item-menu button:focus-visible { background: #936534; outline: 1px solid #e7b35e; }
.item-menu button:disabled { opacity: .5; cursor: default; }

.result { text-align: center; }
.result .big { font-size: 40px; font-weight: 900; margin: 8px 0; }
.result .big.win { color: #ffe082; } .result .big.lose { color: #b0bec5; }
.result table { margin: 10px auto; border-collapse: collapse; font-size: 14px; }
.result td { padding: 3px 12px; } .result td:first-child { color: #e6cfa8; text-align: right; }

.toast { position: fixed; left: 50%; top: 22%; transform: translateX(-50%); padding: 8px 18px; border-radius: 10px; background: rgba(33,33,33,.9); font-size: 15px; pointer-events: none; }
.toast.error { background: rgba(183,28,28,.92); } .toast.warning { background: rgba(230,120,0,.92); } .toast.success { background: rgba(51,105,30,.92); }
`;
