// The same with viem (what the x402 npm packages sign with): signTypedData, then recoverTypedDataAddress.
import { privateKeyToAccount } from 'viem/accounts'
import { recoverTypedDataAddress } from 'viem'
const N = Number(process.env.N ?? 100)
const a = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }
const types = { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] }
let ok = 0
for (let i = 0; i < N; i++) {
  const message = { from: a.address, to: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', value: 1000n, validAfter: 0n, validBefore: 9999999999n, nonce: '0x000000000000000000000000000000000000000000000000000000000000002a' }
  const signature = await a.signTypedData({ domain, types, primaryType: 'TransferWithAuthorization', message })
  if ((await recoverTypedDataAddress({ domain, types, primaryType: 'TransferWithAuthorization', message, signature })) === a.address) ok++
}
console.log(ok)
