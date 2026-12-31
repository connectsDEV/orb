// #120's independently reviewed CLI build. Its hybrid constructor is offline-only;
// the shared ABI cannot establish the network guard of substituted bytes.
export const OFFLINE_POLICY_WASM = 'd1aac7abcde475b55335188ce22b593627bf70b5cf06d59d63fde1eac91ca1ac';

export function checkContractInterface(Spec, wasm) {
  let spec;
  try {
    spec = Spec.fromWasm(wasm);
  } catch (cause) {
    throw new Error('Cannot read the embedded Soroban contract interface.', { cause });
  }
  const fields = spec.funcs();
  const functions = new Map(fields.map(fn => [fn.name.toStringStrict(), fn]));
  const expected = {
    __constructor: ['Policy'],
    __check_auth: ['BytesN<32>', 'U64', 'Vec<Context>'],
    approve: ['Permit'],
    apply_hybrid: ['HybridChange', 'BytesN<3309>', 'Option<BytesN<3309>>'],
    propose_budget: ['BudgetChange'],
    apply_budget: ['BudgetChange'],
    policy: [],
    spending: [],
    stop: [],
    revoke: [],
  };
  if (fields.length !== Object.keys(expected).length || Object.entries(expected).some(([name, types]) => {
    const inputs = functions.get(name)?.inputs;
    return !inputs || inputs.map(input => typeName(input.type)).join(',') !== types.join(',');
  })) throw new Error('Unexpected embedded hybrid spending function interface.');

  checkStruct(spec, 'Policy', {
    administrator: 'Address', co_approver: 'Address', hybrid_key: 'Option<BytesN<1952>>', signer: 'Address',
    network: 'BytesN<32>', scope: 'BytesN<32>', asset: 'Address', merchant: 'Address', total: 'I128', daily: 'I128',
    maximum_total: 'I128', maximum_daily: 'I128', expires_at: 'U64', expires_ledger: 'U32',
  });
  checkStruct(spec, 'HybridChange', {
    network: 'BytesN<32>', account: 'Address', scope: 'BytesN<32>', policy_digest: 'BytesN<32>',
    key_digest: 'BytesN<32>', revision: 'U32', expires_at: 'U64', expires_ledger: 'U32', action: 'HybridAction',
  });
  checkStruct(spec, 'Permit', {
    scope: 'BytesN<32>', obligation: 'BytesN<32>', payload: 'BytesN<32>', revision: 'U32', nonce: 'U64',
    amount: 'I128', expires_at: 'U64', expires_ledger: 'U32',
  });
  const actions = entriesNamed(spec, 'scSpecEntryUdtUnionV0', 'HybridAction');
  const cases = actions[0]?.value.cases;
  if (actions.length !== 1 || cases.length !== 2 || !cases.every(item => item.type === 'scSpecUdtUnionCaseTupleV0') ||
      cases.map(item => `${item.value.name}:${item.value.type.map(typeName)}`).sort().join(';') !==
        'Budget:I128,I128;Rotate:BytesN<1952>') {
    throw new Error('Unexpected embedded HybridAction interface.');
  }
}

const shortName = name => name.toStringStrict().split('::').at(-1);
const entriesNamed = (spec, kind, name) => spec.entries.filter(entry => entry.type === kind && shortName(entry.value.name) === name);

function typeName(type) {
  switch (type.type) {
    case 'scSpecTypeBytesN': return `BytesN<${type.value.n}>`;
    case 'scSpecTypeOption': return `Option<${typeName(type.value.valueType)}>`;
    case 'scSpecTypeVec': return `Vec<${typeName(type.value.elementType)}>`;
    case 'scSpecTypeUdt': return shortName(type.value.name);
    default: return type.type.slice('scSpecType'.length);
  }
}

function checkStruct(spec, name, expected) {
  const entries = entriesNamed(spec, 'scSpecEntryUdtStructV0', name);
  const fields = entries[0]?.value.fields;
  if (entries.length !== 1 || fields.length !== Object.keys(expected).length ||
      new Set(fields.map(field => field.name.toStringStrict())).size !== fields.length ||
      fields.some(field => !Object.hasOwn(expected, field.name.toStringStrict()) ||
        expected[field.name.toStringStrict()] !== typeName(field.type))) {
    throw new Error(`Unexpected embedded ${name} interface.`);
  }
}
