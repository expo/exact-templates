import type { Answer, Overlay, Result, Sources } from './app.contract.d.ts';
// The landmarks and collections of Apple's sample, whose notice is LICENSE-APPLE.txt
import data from './data/landmarks.json';

// app.json’s app.id: change the two together.
export const appId = 'com.example.landmarks';
export const grants = 'device.geolocation locationPurpose';

type Collection = Result<'loadCollections'>[number];

// The collections live in memory, as the sample's `ModelData` keeps them:
// a launch starts from the sample's again.
let collections: Collection[] = data.collections.map((c) => ({ ...c, landmarkIds: [...c.landmarkIds] }));
const ok = (id = '') => ({ ok: true, id });
const edit = (id: string, change: (c: Collection) => Collection) => {
  collections = collections.map((c) => (c.id === id ? change(c) : c));
  return ok(id);
};

// The landmarks dropped, in their order, before the member `before`, or at the end when it is "" or no member, as a
// list's `reorderdrop` names its place. A member dropped moves there, so Favorites reorders by the same drop; unlike
// `toggleMember`, a drop never takes a landmark out, and it adds no unknown id.
const place = (c: Collection, landmarks: string[], before: string): Collection => {
  const placed = landmarks.filter((l, i) => data.landmarks.some((known) => known.id === l) && landmarks.indexOf(l) === i);
  const at = c.landmarkIds.includes(before) ? c.landmarkIds.indexOf(before) : c.landmarkIds.length;
  const rest = (ids: string[]): string[] => ids.filter((l) => !placed.includes(l));
  return { ...c, landmarkIds: [...rest(c.landmarkIds.slice(0, at)), ...placed, ...rest(c.landmarkIds.slice(at))] };
};

// The landmarks dropped that the collection lacks, after its members in the order dropped, and no unknown id. Unlike
// `place`, it never moves a member, so a landmark a collection holds stays where it is however often it is dropped.
const join = (c: Collection, landmarks: string[]): Collection => ({
  ...c,
  landmarkIds: [...c.landmarkIds, ...landmarks.filter((l, i) => data.landmarks.some((known) => known.id === l) && !c.landmarkIds.includes(l) && landmarks.indexOf(l) === i)],
});

const sources: Sources = {
  loadData: (): Result<'loadData'> => ({ landmarks: data.landmarks }),
  loadCollections: (): Result<'loadCollections'> => collections,
  // The sample's `addUserCollection`: the next id after the highest, with its placeholder text.
  addCollection: () => {
    const id = String(Math.max(1001, ...collections.map((c) => Number(c.id))) + 1);
    collections = [...collections, { id, name: 'New Collection', description: 'Add a description for your collection here…', landmarkIds: [] }];
    return ok(id);
  },
  rename: ([id, name]) => edit(id, (c) => ({ ...c, name })),
  describe: ([id, description]) => edit(id, (c) => ({ ...c, description })),
  // In, it goes at the end, as the sample appends it; out, the rest keep their order.
  toggleMember: ([id, landmark]) => edit(id, (c) => ({
    ...c,
    landmarkIds: c.landmarkIds.includes(landmark) ? c.landmarkIds.filter((l) => l !== landmark) : [...c.landmarkIds, landmark],
  })),
  // What a drop on Favorites places (LLP 1094.002 D9), by `place`
  placeMembers: ([id, landmarks, before]) => edit(id, (c) => place(c, landmarks, before)),
  // What a drop on a collection adds, by `join`
  addMembers: ([id, landmarks]) => edit(id, (c) => join(c, landmarks)),
  removeCollection: ([id]) => {
    collections = collections.filter((c) => c.id !== id);
    return ok(id);
  },
};
// A drop shows in the commit that sends it, before its reply: Favorites' gap closes as the card takes its place, and
// a tile refuses a landmark it was just given. A write the answer was asked after already shows there.
export const overlay: Overlay = (source, _args, answer, writes) => {
  if (source !== 'loadCollections') {
    return undefined;
  }
  let shown = answer as Collection[];
  for (const w of writes) {
    if (w.answered) {
      continue;
    }
    if (w.source === 'placeMembers') {
      const [id, landmarks, before] = w.args as [string, string[], string];
      shown = shown.map((c) => (c.id === id ? place(c, landmarks, before) : c));
    } else if (w.source === 'addMembers') {
      const [id, landmarks] = w.args as [string, string[]];
      shown = shown.map((c) => (c.id === id ? join(c, landmarks) : c));
    }
  }
  return shown as never;
};
export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
