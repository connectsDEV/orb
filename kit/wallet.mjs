import { StellarWalletsKit as wallet } from '@stellar-wallets-kit/kit/sdk';
import { Networks } from '@stellar-wallets-kit/kit/types';
import { VarialModule, VARIAL_ID } from '@stellar-wallets-kit/kit/modules/varial';

wallet.init({ network: Networks.TESTNET, modules: [new VarialModule()], selectedWalletId: VARIAL_ID });

export async function connect() {
  const { address } = await wallet.fetchAddress();
  if ((await wallet.getNetwork()).networkPassphrase !== Networks.TESTNET) throw new Error('Switch Varial to testnet.');
  return address;
}

export async function sign({ address, unsignedXdr }) {
  if ((await wallet.getAddress()).address !== address || (await wallet.getNetwork()).networkPassphrase !== Networks.TESTNET)
    throw new Error('Wallet account or network changed.');
  const { signedTxXdr, signerAddress } = await wallet.signTransaction(unsignedXdr, {
    address, networkPassphrase: Networks.TESTNET,
  });
  if (!signedTxXdr || (signerAddress && signerAddress !== address)) throw new Error('Signature not confirmed.');
  return signedTxXdr;
}
