// Gas benchmark for SafeHodl (ERC-4337 v0.6). Prints a table; does not assert.
// Run: npm run gas
const hre = require("hardhat");
const crypto = require("crypto");
const { ethers } = hre;

const MODE = { GAS_AND_FEE: 0, GAS_ONLY: 1, FREE: 2 };
const GAS = {
  callGasLimit: 1000000n,
  verificationGasLimit: 3000000n,
  preVerificationGas: 0n, // excluded so numbers reflect on-chain execution only
  maxFeePerGas: ethers.parseUnits("2", "gwei"),
  maxPriorityFeePerGas: ethers.parseUnits("1", "gwei"),
};
const RATE = ethers.parseEther("1");

// Deterministic passkey so runs are comparable.
function fixedPasskey() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(crypto.createHash("sha256").update("safehodl-gas-bench").digest());
  const pub = ecdh.getPublicKey();
  const b64 = (b) => Buffer.from(b).toString("base64url");
  const privateKey = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64(ecdh.getPrivateKey()), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) },
    format: "jwk",
  });
  return { privateKey, publicKey: "0x" + pub.toString("hex") };
}

const AUTH_DATA = Buffer.concat([crypto.createHash("sha256").update("safehodl.test").digest(), Buffer.from([0x05]), Buffer.alloc(4)]);
const PRE = '{"type":"webauthn.get","challenge":"';
const POST = '","origin":"https://safehodl.test"}';
function passkeySign(pk, hash) {
  const cd = PRE + Buffer.from(ethers.getBytes(hash)).toString("base64url") + POST;
  const msg = Buffer.concat([AUTH_DATA, crypto.createHash("sha256").update(cd).digest()]);
  const sig = crypto.sign("sha256", msg, { key: pk.privateKey, dsaEncoding: "ieee-p1363" });
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "uint256", "bytes", "string", "string"],
    [ethers.toBigInt(sig.subarray(0, 32)), ethers.toBigInt(sig.subarray(32)), AUTH_DATA, PRE, POST]
  );
}

describe("Gas report", function () {
  this.timeout(300000);
  const rows = [];

  it("measures", async function () {
    const [deployer, pmSigner, bundler, alice] = await ethers.getSigners();
    const entryPoint = await ethers.deployContract("EntryPoint");
    const cutFacet = await ethers.deployContract("DiamondCutFacet");
    const loupeFacet = await ethers.deployContract("DiamondLoupeFacet");
    const accountFacet = await ethers.deployContract("AccountFacet");
    const receiverFacet = await ethers.deployContract("TokenReceiverFacet");
    const verifier = await ethers.deployContract("Secp256r1VerificationFacet");
    const dfh = await ethers.deployContract("DefaultFallbackHandler", [deployer.address, cutFacet.target, accountFacet.target, receiverFacet.target, loupeFacet.target]);
    const registry = await ethers.deployContract("FacetRegistry", [deployer.address]);
    const factory = await ethers.deployContract("SafeHodlFactory", [accountFacet.target, entryPoint.target, registry.target, dfh.target]);
    const paymaster = await ethers.deployContract("SafeHodlPaymaster", [entryPoint.target, pmSigner.address]);
    await paymaster.deposit({ value: ethers.parseEther("10") });
    await paymaster.connect(pmSigner).addStake(86400, { value: ethers.parseEther("1") });
    const token = await ethers.deployContract("MockToken");

    const pk = fixedPasskey();
    const wallet = await factory.getFunction("getAddress")(verifier.target, pk.publicKey, 0);
    await token.mint(wallet, ethers.parseEther("1000"));
    await deployer.sendTransaction({ to: wallet, value: ethers.parseEther("1") });
    const acc = accountFacet.interface, erc = token.interface;
    const exec = (to, value, data) => acc.encodeFunctionData("execute", [to, value, data, ethers.ZeroAddress, "0x"]);

    async function op(callData, { mode = null, initCode = "0x", fee = 0n } = {}) {
      const o = { sender: wallet, nonce: await entryPoint.getNonce(wallet, 0), initCode, callData, ...GAS, paymasterAndData: "0x", signature: "0x" };
      if (mode !== null) {
        const pd = { token: token.target, mode, validUntil: 0, fee, exchangeRate: RATE, postpaid: false, signature: "0x" };
        const s = await pmSigner.signMessage(ethers.getBytes(await paymaster.getHash(o, pd)));
        o.paymasterAndData = ethers.solidityPacked(["address", "address", "uint8", "uint48", "uint256", "uint256", "bytes"], [paymaster.target, token.target, mode, 0, fee, RATE, s]);
      }
      o.signature = passkeySign(pk, await entryPoint.getUserOpHash(o));
      return o;
    }
    async function run(name, o) {
      const r = await (await entryPoint.connect(bundler).handleOps([o], bundler.address, { gasLimit: 10000000 })).wait();
      const ev = r.logs.map((l) => { try { return entryPoint.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "UserOperationEvent");
      if (!ev.args.success) throw new Error(name + " failed");
      rows.push({ scenario: name, "handleOps tx gas": Number(r.gasUsed), "userOp actualGasUsed": Number(ev.args.actualGasUsed) });
    }

    const initCode = ethers.concat([factory.target, factory.interface.encodeFunctionData("createAccount", [verifier.target, pk.publicKey, 0])]);
    await run("1. deploy wallet + approve (FREE paymaster)", await op(exec(token.target, 0, erc.encodeFunctionData("approve", [paymaster.target, ethers.MaxUint256])), { mode: MODE.FREE, initCode }));
    await run("2. ERC20 transfer (self-paid ETH)", await op(exec(token.target, 0, erc.encodeFunctionData("transfer", [alice.address, 1n]))));
    await run("3. ETH transfer (self-paid ETH)", await op(exec(alice.address, 1n, "0x")));
    await run("4. ERC20 transfer (FREE paymaster)", await op(exec(token.target, 0, erc.encodeFunctionData("transfer", [alice.address, 1n])), { mode: MODE.FREE }));
    await run("5. ERC20 transfer (GAS_ONLY token paymaster)", await op(exec(token.target, 0, erc.encodeFunctionData("transfer", [alice.address, 1n])), { mode: MODE.GAS_ONLY }));
    await run("6. ERC20 transfer (GAS_AND_FEE token paymaster)", await op(exec(token.target, 0, erc.encodeFunctionData("transfer", [alice.address, 1n])), { mode: MODE.GAS_AND_FEE, fee: 1000n }));
    await run("7. executeBatch 3x ERC20 transfer (self-paid)", await op(acc.encodeFunctionData("executeBatch", [
      [token.target, token.target, token.target], [0, 0, 0],
      [1n, 2n, 3n].map((v) => erc.encodeFunctionData("transfer", [alice.address, v]))])));

    const h = ethers.keccak256("0xbeef");
    const w = await ethers.getContractAt("Secp256r1VerificationFacet", wallet);
    const g = await w.isValidSignature.estimateGas(h, passkeySign(pk, h));
    rows.push({ scenario: "8. isValidSignature (ERC-1271, eth_estimateGas)", "handleOps tx gas": Number(g), "userOp actualGasUsed": "" });
  });

  after(() => console.table(rows));
});
