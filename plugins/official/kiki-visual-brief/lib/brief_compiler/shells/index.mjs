/**
 * Registry of all 8 Macro-Topology Shell Planners & Composers.
 */

import { composeSwissInkGrid, planSwissInkGrid } from './swiss_ink_grid.mjs';
import { composeBroadsheetGazette, planBroadsheetGazette } from './broadsheet_gazette.mjs';
import { composeFolioMarginalia, planFolioMarginalia } from './folio_marginalia.mjs';
import { composeTactileSynthDeck, planTactileSynthDeck } from './tactile_synth_deck.mjs';
import { composeZineNeobrutal, planZineNeobrutal } from './zine_neobrutal.mjs';
import { composeCyanotypePlate, planCyanotypePlate } from './cyanotype_plate.mjs';
import { composeAtelierMonograph, planAtelierMonograph } from './atelier_monograph.mjs';
import { composeNocturnalObsidian, planNocturnalObsidian } from './nocturnal_obsidian.mjs';

export const SHELL_COMPOSERS = {
  'swiss-ink-grid': {
    id: 'swiss-ink-grid',
    morphology: 'swiss',
    plan: planSwissInkGrid,
    compose: composeSwissInkGrid,
  },
  'broadsheet-gazette': {
    id: 'broadsheet-gazette',
    morphology: 'gazette',
    plan: planBroadsheetGazette,
    compose: composeBroadsheetGazette,
  },
  'folio-marginalia': {
    id: 'folio-marginalia',
    morphology: 'folio',
    plan: planFolioMarginalia,
    compose: composeFolioMarginalia,
  },
  'tactile-synth-deck': {
    id: 'tactile-synth-deck',
    morphology: 'synth',
    plan: planTactileSynthDeck,
    compose: composeTactileSynthDeck,
  },
  'zine-neobrutal': {
    id: 'zine-neobrutal',
    morphology: 'zine',
    plan: planZineNeobrutal,
    compose: composeZineNeobrutal,
  },
  'cyanotype-plate': {
    id: 'cyanotype-plate',
    morphology: 'plate',
    plan: planCyanotypePlate,
    compose: composeCyanotypePlate,
  },
  'atelier-monograph': {
    id: 'atelier-monograph',
    morphology: 'atelier',
    plan: planAtelierMonograph,
    compose: composeAtelierMonograph,
  },
  'nocturnal-obsidian': {
    id: 'nocturnal-obsidian',
    morphology: 'obsidian',
    plan: planNocturnalObsidian,
    compose: composeNocturnalObsidian,
  },
};

export function getShellComposer(shellId) {
  const c = SHELL_COMPOSERS[shellId];
  if (!c) throw new Error(`No shell composer registered for "${shellId}"`);
  return c;
}
