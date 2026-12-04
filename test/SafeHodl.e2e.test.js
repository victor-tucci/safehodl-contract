// End-to-end tests for SafeHodl (ERC-4337 v0.6) + SafeHodlPaymaster on the local Hardhat network.
// Run: npm test                    (Solidity P-256 fallback path)
//      npm run test:precompile     (RIP-7212 / EIP-7951 precompile path)
const { expect } = require("chai");
const hre = require("hardhat");
const crypto = require("crypto");

const { ethers } = hre;
const MODE = { GAS_AND_FEE: 0, GAS_ONLY: 1, FREE: 2 };
const GAS = {
  callGasLimit: 500000n,
  verificationGasLimit: 2500000n, // P-256 verification in Solidity is expensive
  preVerificationGas: 100000n,
  maxFeePerGas: ethers.parseUnits("2", "gwei"),
  maxPriorityFeePerGas: ethers.parseUnits("1", "gwei"),
};
const RATE = ethers.parseEther("1"); // 1 token unit per wei

// ---------- passkey (WebAuthn P-256) helpers ----------
function newPasskey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = publicKey.export({ format: "jwk" });
  const hex = (s) => Buffer.from(s, "base64url").toString("hex");
  return { privateKey, publicKey: "0x04" + hex(jwk.x) + hex(jwk.y) };
}

const AUTH_DATA = Buffer.concat([
  crypto.createHash("sha256").update("safehodl.test").digest(), // rpIdHash
  Buffer.from([0x05]), // flags: UP | UV
  Buffer.alloc(4), // signCount
]);
const CLIENT_PRE = '{"type":"webauthn.get","challenge":"';
const CLIENT_POST = '","origin":"https://safehodl.test"}';

function passkeySign(passkey, hash) {
  const challenge = Buffer.from(ethers.getBytes(hash)).toString("base64url");
  const clientDataJSON = CLIENT_PRE + challenge + CLIENT_POST;
  const msg = Buffer.concat([AUTH_DATA, crypto.createHash("sha256").update(clientDataJSON).digest()]);
  const sig = crypto.sign("sha256", msg, { key: passkey.privateKey, dsaEncoding: "ieee-p1363" });
  return ethers.AbiCoder.defaultAbiCoder().encode(
    ["uint256", "uint256", "bytes", "string", "string"],
    [ethers.toBigInt(sig.subarray(0, 32)), ethers.toBigInt(sig.subarray(32)), AUTH_DATA, CLIENT_PRE, CLIENT_POST]
  );
}

// Decodes the EntryPoint FailedOp(uint256,string) reason from a reverted handleOps call.
async function failedOpReason(promise) {
  try {
    await promise;
  } catch (e) {
    const data = e.data || e.error?.data || e.info?.error?.data;
    if (typeof data === "string" && data.startsWith("0x220266b6")) {
      return ethers.AbiCoder.defaultAbiCoder().decode(["uint256", "string"], "0x" + data.slice(10))[1];
    }
    return e.message;
  }
  throw new Error("expected handleOps to revert");
}

describe("SafeHodl + SafeHodlPaymaster (ERC-4337 v0.6)", function () {
  this.timeout(120000);

  let deployer, pmSigner, bundler;
  let entryPoint, accountFacet, verificationFacet, factory, paymaster, token, reverter;
  let passkey, wallet, accountIface, erc20Iface;

  before(async function () {
    [deployer, pmSigner, bundler] = await ethers.getSigners();

    entryPoint = await ethers.deployContract("EntryPoint");
    const cutFacet = await ethers.deployContract("DiamondCutFacet");
    const loupeFacet = await ethers.deployContract("DiamondLoupeFacet");
    accountFacet = await ethers.deployContract("AccountFacet");
    const receiverFacet = await ethers.deployContract("TokenReceiverFacet");
    verificationFacet = await ethers.deployContract("Secp256r1VerificationFacet");
    const fallbackHandler = await ethers.deployContract("DefaultFallbackHandler", [
      deployer.address, cutFacet.target, accountFacet.target, receiverFacet.target, loupeFacet.target,
    ]);
    const registry = await ethers.deployContract("FacetRegistry", [deployer.address]);
    factory = await ethers.deployContract("SafeHodlFactory", [
      accountFacet.target, entryPoint.target, registry.target, fallbackHandler.target,
    ]);

    paymaster = await ethers.deployContract("SafeHodlPaymaster", [entryPoint.target, pmSigner.address]);
    await paymaster.deposit({ value: ethers.parseEther("10") });
    await paymaster.connect(pmSigner).addStake(86400, { value: ethers.parseEther("1") });

    token = await ethers.deployContract("MockToken");
    reverter = await ethers.deployContract("Reverter");

    passkey = newPasskey();
    // NOTE: ethers v6 Contract has its own getAddress(), so call the factory's via getFunction.
    wallet = await factory.getFunction("getAddress")(verificationFacet.target, passkey.publicKey, 0);
    await token.mint(wallet, ethers.parseEther("1000"));

    accountIface = accountFacet.interface;
    erc20Iface = token.interface;
  });

  const execute = (to, data) => accountIface.encodeFunctionData("execute", [to, 0, data, ethers.ZeroAddress, "0x"]);

  // execute(dest, 0, data) and then approve the paymaster in the same op (execute's approveToken/approveFunc)
  const executeWithApprove = (to, data) => accountIface.encodeFunctionData("execute", [
    to, 0, data, token.target, erc20Iface.encodeFunctionData("approve", [paymaster.target, ethers.MaxUint256]),
  ]);

  async function buildOp(callData, mode, { initCode = "0x", fee = 0n, signWith = null, postpaid = false } = {}) {
    const op = {
      sender: wallet,
      nonce: await entryPoint.getNonce(wallet, 0),
      initCode,
      callData,
      ...GAS,
      paymasterAndData: "0x",
      signature: "0x",
    };
    const pmData = { token: token.target, mode, validUntil: 0, fee, exchangeRate: RATE, postpaid, signature: "0x" };
    const pmHash = await paymaster.getHash(op, pmData);
    const pmSig = await pmSigner.signMessage(ethers.getBytes(pmHash));
    op.paymasterAndData = ethers.solidityPacked(
      ["address", "address", "uint8", "uint48", "uint256", "uint256", "bytes"],
      [paymaster.target, token.target, mode | (postpaid ? 0x80 : 0), 0, fee, RATE, pmSig]
    );
    op.signature = passkeySign(passkey, signWith ?? (await entryPoint.getUserOpHash(op)));
    return op;
  }

  async function handle(op) {
    const receipt = await (await entryPoint.connect(bundler).handleOps([op], bundler.address, { gasLimit: 8000000 })).wait();
    const ev = receipt.logs.map((l) => { try { return entryPoint.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "UserOperationEvent");
    return ev.args;
  }

  async function chargedBy(fn) {
    const pmBefore = await token.balanceOf(paymaster.target);
    const result = await fn();
    return { result, charged: (await token.balanceOf(paymaster.target)) - pmBefore };
  }

  it("deploys the wallet via initCode and approves the paymaster in a FREE sponsored op", async function () {
    const initCode = ethers.concat([
      factory.target,
      factory.interface.encodeFunctionData("createAccount", [verificationFacet.target, passkey.publicKey, 0]),
    ]);
    const ev = await handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("approve", [paymaster.target, ethers.MaxUint256])), MODE.FREE, { initCode }));
    expect(ev.success).to.equal(true);
    expect(await ethers.provider.getCode(wallet)).to.not.equal("0x");
    expect(await token.allowance(wallet, paymaster.target)).to.equal(ethers.MaxUint256);
  });

  it("registers hot-path 4337 selectors on the wallet itself (no DefaultFallbackHandler lookup in validation)", async function () {
    const loupe = await ethers.getContractAt("DiamondLoupeFacet", wallet);
    for (const fn of ["validateUserOp", "execute", "executeBatch"]) {
      expect(await loupe.facetAddressFromStorage(accountIface.getFunction(fn).selector), fn).to.equal(accountFacet.target);
    }
    // Not stored per wallet (saves deploy gas); still reachable through the DefaultFallbackHandler.
    for (const fn of ["entryPoint", "getNonce"]) {
      expect(await loupe.facetAddressFromStorage(accountIface.getFunction(fn).selector), fn).to.equal(ethers.ZeroAddress);
    }
    const asAccount = await ethers.getContractAt("AccountFacet", wallet);
    expect(await asAccount.entryPoint()).to.equal(entryPoint.target);
  });

  it("accepts both low-s and high-s passkey signatures (ERC-1271)", async function () {
    const N = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551n;
    const asVerifier = await ethers.getContractAt("Secp256r1VerificationFacet", wallet);
    const coder = ethers.AbiCoder.defaultAbiCoder();
    const types = ["uint256", "uint256", "bytes", "string", "string"];
    for (let i = 0; i < 4; i++) {
      const h = ethers.keccak256(ethers.toUtf8Bytes("msg" + i));
      const [r, sv, a, pre, post] = coder.decode(types, passkeySign(passkey, h));
      for (const sVal of [sv, N - sv]) {
        expect(await asVerifier.isValidSignature(h, coder.encode(types, [r, sVal, a, pre, post]))).to.equal("0x1626ba7e");
      }
      expect(await asVerifier.isValidSignature(ethers.keccak256(h), coder.encode(types, [r, sv, a, pre, post]))).to.equal("0xffffffff");
    }
  });

  it("charges the account even when the user's call reverts", async function () {
    const walletBefore = await token.balanceOf(wallet);
    const { result: ev, charged } = await chargedBy(async () =>
      handle(await buildOp(execute(reverter.target, reverter.interface.encodeFunctionData("boom")), MODE.GAS_ONLY)));
    expect(ev.success).to.equal(false);
    expect(charged).to.be.gt(0n);
    expect(walletBefore - (await token.balanceOf(wallet))).to.equal(charged);
  });

  it("charges the account even when the op revokes the paymaster allowance (old griefing vector)", async function () {
    const { result: ev, charged } = await chargedBy(async () =>
      handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("approve", [paymaster.target, 0])), MODE.GAS_ONLY)));
    expect(ev.success).to.equal(true);
    expect(charged).to.be.gt(0n);
  });

  it("rejects a token-paid op in validation when there is no prior allowance (AA33)", async function () {
    const reason = await failedOpReason(entryPoint.connect(bundler).handleOps(
      [await buildOp(execute(token.target, "0x"), MODE.GAS_ONLY)], bundler.address, { gasLimit: 8000000 }));
    expect(reason).to.match(/AA33/);
  });

  it("POSTPAID: absorbs the gas (no bundle failure) when execution reverts and rolls back the approve", async function () {
    expect(await token.allowance(wallet, paymaster.target)).to.equal(0n);
    const walletBefore = await token.balanceOf(wallet);
    const { result: ev, charged } = await chargedBy(async () =>
      handle(await buildOp(executeWithApprove(reverter.target, reverter.interface.encodeFunctionData("boom")), MODE.GAS_ONLY, { postpaid: true })));
    expect(ev.success).to.equal(false);
    expect(charged).to.equal(0n);
    expect(await token.balanceOf(wallet)).to.equal(walletBefore);
    expect(await token.allowance(wallet, paymaster.target)).to.equal(0n);
  });

  it("POSTPAID: tx + approve in the same op, and the gas is paid in tokens in postOp", async function () {
    expect(await token.allowance(wallet, paymaster.target)).to.equal(0n);
    const amount = ethers.parseEther("1");
    const walletBefore = await token.balanceOf(wallet);
    const { result: ev, charged } = await chargedBy(async () =>
      handle(await buildOp(executeWithApprove(token.target, erc20Iface.encodeFunctionData("transfer", ["0x000000000000000000000000000000000000dEaD", amount])), MODE.GAS_ONLY, { postpaid: true })));
    expect(ev.success).to.equal(true);
    expect(charged).to.be.gt(0n);
    expect(walletBefore - (await token.balanceOf(wallet))).to.equal(charged + amount);
    expect(await token.allowance(wallet, paymaster.target)).to.equal(ethers.MaxUint256); // infinite approvals are not decreased

    // revoke again for the following tests
    await handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("approve", [paymaster.target, 0])), MODE.FREE));
  });

  it("POSTPAID: rejects in validation when the token balance can't cover the worst case (AA33)", async function () {
    const poor = new ethers.Wallet(ethers.hexlify(ethers.randomBytes(32))); // unrelated: we drain the wallet instead
    const bal = await token.balanceOf(wallet);
    await handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("transfer", [poor.address, bal])), MODE.FREE));
    const reason = await failedOpReason(entryPoint.connect(bundler).handleOps(
      [await buildOp(executeWithApprove(token.target, "0x"), MODE.GAS_ONLY, { postpaid: true })], bundler.address, { gasLimit: 8000000 }));
    expect(reason).to.match(/AA33/);
    await token.mint(wallet, ethers.parseEther("1000"));
  });

  it("GAS_AND_FEE charges gas + fee and refunds the unused pre-charge", async function () {
    await handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("approve", [paymaster.target, ethers.MaxUint256])), MODE.FREE));

    const fee = ethers.parseEther("0.5");
    const amount = ethers.parseEther("1");
    const walletBefore = await token.balanceOf(wallet);
    const { result: ev, charged } = await chargedBy(async () =>
      handle(await buildOp(execute(token.target, erc20Iface.encodeFunctionData("transfer", ["0x000000000000000000000000000000000000dEaD", amount])), MODE.GAS_AND_FEE, { fee })));

    const maxPreCharge = (GAS.verificationGasLimit * 3n + GAS.callGasLimit + GAS.preVerificationGas + 35000n) * GAS.maxFeePerGas + fee;
    expect(ev.success).to.equal(true);
    expect(charged).to.be.gt(fee);
    expect(charged).to.be.lt(maxPreCharge); // excess was refunded
    expect(walletBefore - (await token.balanceOf(wallet))).to.equal(charged + amount);
  });

  it("rejects a UserOp signed over the wrong hash (AA24)", async function () {
    const op = await buildOp(execute(token.target, "0x"), MODE.FREE, { signWith: ethers.keccak256("0x1234") });
    const reason = await failedOpReason(entryPoint.connect(bundler).handleOps([op], bundler.address, { gasLimit: 8000000 }));
    expect(reason).to.match(/AA24/);
  });
});
