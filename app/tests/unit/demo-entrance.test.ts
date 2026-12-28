import { describe, expect, it } from 'vitest';
import { entranceFeatures, entrancePeople, FULL_PERSONA_ID } from '../../src/client/demoEntrance.js';
import { NAV_LAYOUT } from '../../src/client/navLayout.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { FULL_USER, FULL_USER_ID } from '../../src/server/demo-extras/context.js';

// The demo's first screen (2026-12-28).
describe('the demo entrance', () => {
  it('lists the tabs after home by their names and in their order', () => {
    expect(entranceFeatures(false).map((f) => f.label)).toEqual(NAV_LAYOUT.filter((i) => i.key !== 'home').map((i) => i.label));
    for (const f of entranceFeatures(false)) expect(f.about).not.toBe('');
  });

  it('leaves the rental screens out of the published pages, which do not have them', () => {
    expect(entranceFeatures(true).map((f) => f.key)).not.toContain('rental');
    expect(entranceFeatures(true)).toHaveLength(entranceFeatures(false).length - 1);
  });

  it('knows the person with every permission and has words for each of the others', () => {
    expect(FULL_PERSONA_ID).toBe(FULL_USER_ID);
    const people = entrancePeople([...SAMPLE_USERS, FULL_USER]);
    expect(people.map((p) => p.id).sort()).toEqual(SAMPLE_USERS.map((u) => u.id).sort());
    for (const p of people) {
      expect(p.title).not.toBe(p.name);
      expect(p.about).not.toBe('');
    }
    expect(people[0]?.id).toBe('u-noaccess-d');
  });

  it('still lists someone it has no words for, last and by the server’s label', () => {
    const people = entrancePeople([{ id: 'u-new', displayName: '新しい人', roleLabel: '広報課' }, ...SAMPLE_USERS]);
    expect(people.at(-1)).toEqual({ id: 'u-new', name: '新しい人', title: '新しい人', about: '広報課' });
  });
});
