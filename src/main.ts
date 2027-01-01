import './ui/style.css';
import { ADMIRALS, type AdmiralId } from './ai/admiral';
import { Game, type Snapshot } from './game';
import { SCENARIOS, type ScenarioId } from './sim/scenarios';
import { $ } from './ui/hud';

declare global {
  interface Window {
    /** Read-only view of the running battle for the browser tests. */
    orbital?: { snapshot(): Snapshot };
  }
}

function choices(box: string, name: string, items: readonly { id: string; name: string; tag: string; blurb: string }[]): void {
  items.forEach((it, i) => {
    const l = document.createElement('label');
    l.className = 'pick';
    l.innerHTML = `<input type="radio" name="${name}" value="${it.id}"${i === 0 ? ' checked' : ''}><em>${it.tag}</em><b>${it.name}</b><span>${it.blurb}</span>`;
    $(box).append(l);
  });
}

const chosen = (name: string): string => document.querySelector<HTMLInputElement>(`input[name="${name}"]:checked`)!.value;

choices('scenarios', 'scenario', SCENARIOS);
choices('admirals', 'admiral', Object.values(ADMIRALS).map((a) => ({ id: a.id, name: a.name, tag: a.title, blurb: a.blurb })));

try {
  const game = new Game();
  game.showMute();
  $('play').onclick = () => game.play(chosen('scenario') as ScenarioId, chosen('admiral') as AdmiralId);
  $('watch').onclick = () => game.watch(chosen('scenario') as ScenarioId, chosen('admiral') as AdmiralId);
  window.orbital = { snapshot: () => game.snapshot() };
} catch (e) {
  console.error(e);
  $('menu').hidden = true;
  $('fatal').hidden = false;
  $('fatal').textContent = 'This game needs WebGL2. Turn on hardware acceleration in your browser settings, or try another browser.';
}
