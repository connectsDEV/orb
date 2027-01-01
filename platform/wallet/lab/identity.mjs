// Public identifiers for one isolated testutils instance, not accounts or signing keys.
export const token = 'CA3TONZXG43TONZXG43TONZXG43TONZXG43TONZXG43TONZXG43TPZJN';
export const registry = 'CA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQIBV';
export const auditorId = 0;
export const controlRegistry = 'CA5TWOZ3HM5TWOZ3HM5TWOZ3HM5TWOZ3HM5TWOZ3HM5TWOZ3HM5TXYJS';
export const amounts = Object.freeze({ deposit: 100, transfer: 37, withdraw: 12 });
const shared = ['consent', 'save', 'restore', 'refusals', 'forget'];
const operations = {
  a: [...shared, 'register', 'deposit', 'merge', 'transfer'],
  b: [...shared, 'register', 'merge', 'withdraw'],
  auditor: [...shared, 'publicKey'],
  control: ['consent', 'unrelatedControl', 'forget'],
};
export const allowed = (role, operation) => Object.hasOwn(operations, role) && operations[role].includes(operation);
export const holders = Object.freeze([
  'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN',
  'GA4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSOJZHE4TSD4O',
]);
