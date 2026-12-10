import { afterEach, describe, expect, it } from 'vitest';
import { takeDepartmentOrder } from '../../src/client/api.js';
import { BUILTIN_DEPARTMENT_ORDER, compareDepartments, departmentChoices, departmentOrderFromAssignments, setDepartmentOrder } from '../../src/shared/departments.js';

afterEach(() => setDepartmentOrder(null));

describe('department order (2026-11-05)', () => {
  it('puts each 部 before its 課, in the organisation order', () => {
    const shuffled = ['システム課', '会場課', '内務部', '総務部', '役員会', '渉外課', '外務部', '会計課', '広報課', '企画課'];
    expect([...shuffled].sort(compareDepartments)).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
  });

  it('puts names outside the list after it, in Japanese order', () => {
    expect(['臨時スタッフ', '外務部', 'あ班', '役員会'].sort(compareDepartments)).toEqual(['役員会', '外務部', 'あ班', '臨時スタッフ']);
  });
});

describe('the order set from 部署の割り振り (2026-12-11)', () => {
  it('is the built-in order until one is set', () => {
    expect(departmentOrderFromAssignments()).toBeNull();
    expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
  });

  it('orders and offers the names it is given, the others after them in Japanese order', () => {
    setDepartmentOrder(['役員会', '内務部', '出展管理課', '会場・設備課', '外務部', '制作部', '広報課', 'デザイン課', 'システム局', '会計局']);
    expect(['会計局', '総務部', '広報課', '役員会', '制作部', '会計課', '内務部'].sort(compareDepartments)).toEqual(['役員会', '内務部', '制作部', '広報課', '会計局', '会計課', '総務部']);
    expect(departmentChoices()).toEqual(['役員会', '内務部', '出展管理課', '会場・設備課', '外務部', '制作部', '広報課', 'デザイン課', 'システム局', '会計局']);
    // A copy: a screen changing its list does not change the order.
    departmentChoices().push('合成課');
    expect(departmentChoices()).toHaveLength(10);
  });

  it('puts the built-in order back for anything that is not a list of names, and drops repeats and blanks', () => {
    setDepartmentOrder(['外務部', '外務部', '', 3, '内務部']);
    expect(departmentChoices()).toEqual(['外務部', '内務部']);
    for (const bad of [null, undefined, [], 'a', { names: ['外務部'] }, [1, 2], Array.from({ length: 101 }, (_, i) => `合成${i}課`)]) {
      setDepartmentOrder(['外務部']);
      setDepartmentOrder(bad);
      expect(departmentOrderFromAssignments()).toBeNull();
      expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
    }
  });

  it('is taken from the session in the browser, and the built-in one when the session has none', () => {
    takeDepartmentOrder({ demoAuthentication: false, authMode: 'discord', user: { id: 'iy-1', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false, departmentOrder: ['役員会', '外務部', '内務部'] } });
    expect(departmentChoices()).toEqual(['役員会', '外務部', '内務部']);
    takeDepartmentOrder({ demoAuthentication: false, authMode: 'discord', user: { id: 'iy-1', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false } });
    expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
    takeDepartmentOrder({ demoAuthentication: false, authMode: 'discord', user: { departmentOrder: ['外務部'] } });
    takeDepartmentOrder({ demoAuthentication: true, user: null });
    expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
    takeDepartmentOrder({ user: { departmentOrder: ['外務部'] } });
    takeDepartmentOrder(null);
    expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
  });
});
