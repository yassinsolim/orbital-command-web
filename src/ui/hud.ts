import { type Personality } from '../ai/admiral';
import { BUILDABLE, SPECS, type ShipClass } from '../ships/specs';
import { FORMATIONS, type Formation } from '../sim/formations';
import { type Battle } from '../sim/scenarios';
import { ROLES, counterAdvice, fleetMix, type Role } from '../sim/telemetry';
import { STANCES, SUPPLY_CAP, type GameEvent, type Ship, type Stance, type Team, type World } from '../sim/world';
import { iconSvg } from './icons';

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing element #${id}`);
  return e as T;
};

type HudOrder = 'attackMove' | 'guard' | 'jump' | 'stop';

export interface HudActions {
  build(cls: ShipClass): void;
  cancel(index: number): void;
  formation(f: Formation): void;
  stance(s: Stance): void;
  order(o: HudOrder): void;
  route(): void;
  select(cls: ShipClass): void;
}

const ROLE_NAME: Record<Role, string> = { fighter: 'Fighters', frigate: 'Frigates', destroyer: 'Destroyers', capital: 'Capitals' };

const title = (s: string): string => s[0].toUpperCase() + s.slice(1);
export const clock = (t: number): string => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

/** The DOM part of the interface. Reads the world, never changes it. */
export class Hud {
  private readonly builds = new Map<ShipClass, HTMLButtonElement>();
  private queueKey = '';
  private cardKey = '';
  private bannerTimer = 0;
  private income: { t: number; n: number }[] = [];
  private spectator = false;
  /** Battle time of the last warning about an enemy jump window. */
  private jumpAlert = -99;
  private now = 0;

  constructor(act: HudActions) {
    for (const cls of BUILDABLE) {
      const spec = SPECS[cls];
      const b = document.createElement('button');
      b.className = 'build';
      b.dataset.build = cls;
      b.title = `${spec.role}. ${spec.buildTime} s, ${spec.supply} fleet points${spec.wing > 1 ? `, ${spec.wing} craft` : ''}.`;
      b.innerHTML = `${iconSvg(cls)}<b>${spec.name}</b><em>${spec.cost}</em>`;
      b.onclick = () => act.build(cls);
      $('builds').append(b);
      this.builds.set(cls, b);
    }
    for (const f of FORMATIONS) $('formations').append(this.option('formation', f, () => act.formation(f)));
    for (const s of STANCES) $('stances').append(this.option('stance', s, () => act.stance(s)));
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-order]')) {
      b.onclick = () => act.order(b.dataset.order as HudOrder);
    }
    $('b-route').onclick = () => act.route();
    $('mix-rows').innerHTML = ROLES.map((r) =>
      `<div data-role="${r}"><b class="own">0</b><div class="share own"><i></i></div><span>${ROLE_NAME[r]}</span><div class="share foe"><i></i></div><b class="foe">0</b></div>`).join('');
    $('queue').onclick = (e) => {
      const b = (e.target as Element).closest<HTMLButtonElement>('button');
      if (b) act.cancel(Number(b.dataset.index));
    };
    $('cards').onclick = (e) => {
      const b = (e.target as Element).closest<HTMLButtonElement>('button');
      if (b) act.select(b.dataset.cls as ShipClass);
    };
  }

  private option(kind: string, value: string, run: () => void): HTMLButtonElement {
    const b = document.createElement('button');
    b.textContent = title(value);
    b.dataset[kind] = value;
    b.onclick = run;
    return b;
  }

  begin(battle: Battle, foe: Personality, ally: Personality | null): void {
    this.spectator = ally !== null;
    this.income = [];
    this.queueKey = this.cardKey = '';
    this.jumpAlert = -99;
    $('feed').replaceChildren();
    $('banner').classList.remove('on');
    $('hud').hidden = false;
    $('yard').hidden = this.spectator;
    $('command').hidden = true;
    $('own-name').textContent = ally ? ally.name : 'Your fleet';
    $('foe-name').textContent = foe.name;
    $('foe-hull').parentElement!.style.visibility = battle.opts.scenario === 'laststand' ? 'hidden' : '';
  }

  update(battle: Battle, selected: readonly Ship[], formation: Formation, paused: boolean): void {
    const w = battle.world;
    this.now = w.time;
    $('clock').textContent = clock(w.time);
    const next = battle.nextWaveIn;
    $('status').textContent = paused ? 'Paused' : next !== null ? `Wave ${battle.wave + 1} in ${Math.ceil(next)} s` : battle.opts.scenario === 'laststand' ? 'Final wave' : '';
    for (const team of [0, 1] as const) {
      const k = team === 0 ? 'own' : 'foe';
      const m = w.mothership(team);
      $(`${k}-count`).textContent = String(w.count(team));
      $(`${k}-hull`).style.transform = `scaleX(${m ? m.hull / m.spec.hull : 0})`;
      $(`${k}-shield`).style.transform = `scaleX(${m ? m.shield / m.spec.shield : 0})`;
    }
    this.balance(w);
    if (this.spectator) return;
    this.yard(w);
    this.command(selected, formation);
  }

  /** Shares of both fleets by role, and the ship that answers the enemy's largest one. */
  private balance(w: World): void {
    const own = fleetMix(w, 0);
    const foe = fleetMix(w, 1);
    for (const row of $('mix-rows').children) {
      const role = (row as HTMLElement).dataset.role as Role;
      for (const [side, mix] of [['own', own], ['foe', foe]] as const) {
        row.querySelector(`b.${side}`)!.textContent = String(mix.count[role]);
        row.querySelector<HTMLElement>(`.${side} i`)!.style.transform = `scaleX(${mix.share[role]})`;
      }
    }
    const tip = this.spectator ? null : counterAdvice(w, foe);
    $('mix-tip').textContent = !tip ? '' : tip.covered ? `${ROLE_NAME[tip.threat]} covered` : `Build ${SPECS[tip.cls].name}: ${tip.why}`;
    $('mix-tip').classList.toggle('good', tip?.covered ?? false);
  }

  private yard(w: World): void {
    const t = w.teams[0];
    $('credits').textContent = String(Math.floor(t.credits));
    this.income.push({ t: w.time, n: t.harvested });
    while (this.income.length > 1 && w.time - this.income[0].t > 20) this.income.shift();
    const span = w.time - this.income[0].t;
    $('income').textContent = span > 3 ? `+${Math.round(((t.harvested - this.income[0].n) / span) * 60)} a minute` : '';
    $('supply-n').textContent = `${Math.round(w.supply(0))} of ${SUPPLY_CAP}`;
    for (const [cls, b] of this.builds) b.classList.toggle('poor', t.credits < SPECS[cls].cost);
    $('b-route').hidden = !t.queue.some((q) => SPECS[q.cls].jump);
    const key = t.queue.map((q) => (q.jump ? `${q.cls}+` : q.cls)).join();
    if (key !== this.queueKey) {
      this.queueKey = key;
      $('queue').innerHTML = t.queue.map((q, i) => `<button data-index="${i}"${q.jump ? ' class="routed"' : ''} title="Cancel ${SPECS[q.cls].name}${q.jump ? ', arriving by hyperspace' : ''}" aria-label="Cancel ${SPECS[q.cls].name}"><i></i>${iconSvg(q.cls)}</button>`).join('');
    }
    $('queue').querySelectorAll('i').forEach((e, i) => {
      e.style.transform = `scaleY(${t.queue[i]?.progress ?? 0})`;
    });
  }

  private command(selected: readonly Ship[], formation: Formation): void {
    $('command').hidden = selected.length === 0;
    if (selected.length === 0) return;
    const groups = new Map<ShipClass, { n: number; hull: number }>();
    for (const s of selected) {
      const g = groups.get(s.cls) ?? { n: 0, hull: 0 };
      g.n++;
      g.hull += s.hull / s.spec.hull;
      groups.set(s.cls, g);
    }
    const key = [...groups].map(([c, g]) => `${c}${g.n}`).join();
    if (key !== this.cardKey) {
      this.cardKey = key;
      $('cards').innerHTML = [...groups].map(([c, g]) =>
        `<button class="card" data-cls="${c}" title="Keep only these">${iconSvg(c)}<b>${g.n}</b><span>${SPECS[c].name}</span><div class="bar"><i></i></div></button>`).join('');
    }
    const bars = $('cards').querySelectorAll<HTMLElement>('.bar i');
    [...groups.values()].forEach((g, i) => {
      bars[i].style.transform = `scaleX(${g.hull / g.n})`;
    });
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-formation]')) b.setAttribute('aria-pressed', String(b.dataset.formation === formation));
    const stance = selected.every((s) => s.stance === selected[0].stance) ? selected[0].stance : '';
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-stance]')) b.setAttribute('aria-pressed', String(b.dataset.stance === stance));
    const drives = selected.filter((s) => s.spec.jump);
    const jump = document.querySelector<HTMLButtonElement>('[data-order="jump"]')!;
    jump.hidden = drives.length === 0;
    const wait = Math.ceil(Math.min(...drives.map((s) => s.jumpAt - this.now)));
    jump.textContent = drives.length > 0 && drives.every((s) => s.jump) ? 'Jumping' : wait > 0 ? `Jump in ${wait} s` : 'Jump';
  }

  handle(e: GameEvent): void {
    if (e.type === 'comms') this.say(e.text, e.from, e.team);
    else if (e.type === 'wave') {
      this.banner(`Wave ${e.n} of ${e.of}`, e.boss ? 'Capital ships are jumping in' : e.raid ? 'Raiders will jump in on your flank' : '', e.boss || e.raid);
    } else if (e.type === 'bounty') this.banner(`Wave ${e.n} broken`, `+${e.amount} ore`);
    else if (e.type === 'hyperspace') {
      if (e.team === 1 && e.stage === 'open' && !this.spectator && this.now - this.jumpAlert > 6) {
        this.jumpAlert = this.now;
        this.alert('Enemy jump window opening');
      }
    }
    else if (e.type === 'underAttack' && e.team === 0 && !this.spectator) this.alert(e.cls === 'mothership' ? 'The Mothership is under attack' : 'Collectors are under attack');
    else if (e.type === 'built' && e.team === 0 && !this.spectator) this.alert(`${SPECS[e.cls].name} launched`);
  }

  say(text: string, from: string, team: Team): void {
    const li = document.createElement('li');
    const b = document.createElement('b');
    if (team === 0) li.className = 'ally';
    b.textContent = `${from} `;
    li.append(b, text);
    this.post(li);
  }

  alert(text: string): void {
    const li = document.createElement('li');
    li.className = 'alert';
    li.textContent = text;
    this.post(li);
  }

  private post(li: HTMLLIElement): void {
    const feed = $('feed');
    feed.append(li);
    while (feed.children.length > 5) feed.firstElementChild!.remove();
    window.setTimeout(() => li.classList.add('out'), 7000);
    window.setTimeout(() => li.remove(), 7700);
  }

  banner(text: string, detail = '', danger = false): void {
    const sub = document.createElement('span');
    sub.textContent = detail;
    $('banner').replaceChildren(text, sub);
    $('banner').classList.toggle('danger', danger);
    $('banner').classList.add('on');
    window.clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => $('banner').classList.remove('on'), detail ? 3600 : 2600);
  }
}
