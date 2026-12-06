import type { Answer, Result, Sources } from './app.contract.d.ts';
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
  // What a drop places (LLP 1094.002 D9): the landmarks dropped, in their order, before the member `before`, or at
  // the end when it is "", as a list's `reorderdrop` names its place. A member dropped moves there, so Favorites
  // reorders by the same drop; unlike `toggleMember`, a drop never takes a landmark out, and it adds no unknown id
  placeMembers: ([id, landmarks, before]) => edit(id, (c) => {
    const placed = landmarks.filter((l, i) => data.landmarks.some((known) => known.id === l) && landmarks.indexOf(l) === i);
    const at = before === '' || !c.landmarkIds.includes(before) ? c.landmarkIds.length : c.landmarkIds.indexOf(before);
    const rest = (ids: string[]) => ids.filter((l) => !placed.includes(l));
    return { ...c, landmarkIds: [...rest(c.landmarkIds.slice(0, at)), ...placed, ...rest(c.landmarkIds.slice(at))] };
  }),
  removeCollection: ([id]) => {
    collections = collections.filter((c) => c.id !== id);
    return ok(id);
  },
};
export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);
