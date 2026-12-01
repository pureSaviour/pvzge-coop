// The zombie side's level opens the native seed chooser with one "placeholder" plant per zombie of the world;
// nativeCards.js turns every placeholder card into the zombie card it stands for. Card `Type` keeps the
// placeholder codename, which is how a card is mapped back to its zombie.
// All names exist in the game (docs/game-ids.json); cheap, common plants with ordinary card art.
export const PLACEHOLDER_PLANTS = [
  'peashooter', 'sunflower', 'wallnut', 'potatomine', 'cabbagepult', 'kernelpult', 'snowpea', 'repeater',
  'bonkchoy', 'threepeater', 'iceburg', 'bloomerang', 'splitpea', 'chomper', 'twinsunflower', 'spikeweed',
  'torchwood', 'melonpult', 'lilypad', 'tallnut', 'squash', 'jalapeno', 'cherry_bomb', 'puffshroom',
  'sunshroom', 'starfruit', 'cactus', 'coconutcannon', 'springbean',
];

export const MAX_ZOMBIE_SLOTS = 8;

// [{ placeholder, card }] in chooser order
export function zombieCardMap(world) {
  return world.zombies.filter(z => z.enabled).slice(0, PLACEHOLDER_PLANTS.length)
    .map((card, i) => ({ placeholder: PLACEHOLDER_PLANTS[i], card }));
}
