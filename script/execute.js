const hre = require("hardhat");
const fs = require('fs');
require("dotenv").config();

const PAYMASTER_ADDRESS = process.env.PAYMASTER; // safeHodlpaymaster
const PAYMASTER_TOKEN = process.env.PAYMASTER_TOKEN || "0x405774B2f20202599BDEC69c4002614125Eac4C9"; // default: Beldex token on BSC testnet

// ---------- Paymaster settings ----------
// USE_PAYMASTER=1        -> gas is paid by SafeHodlPaymaster instead of the wallet's BNB
// PAYMASTER_TOKEN        -> ERC20 the user pays gas with (ignored in FREE mode)
// PAYMASTER_MODE         -> 0 = GAS_AND_FEE, 1 = GAS_ONLY, 2 = FREE (default 1)
// PAYMASTER_FEE          -> flat fee in token units (wei of the token), only for GAS_AND_FEE (default 0)
// PAYMASTER_RATE         -> token units per 1 BNB, e.g. "600" for 600 tokens/BNB (scaled by token decimals)
// APPROVE_PAYMASTER=1    -> build an op that only approves the paymaster to pull PAYMASTER_TOKEN (sponsored FREE)
// WITH_APPROVE=1         -> do the normal transaction AND approve the paymaster in the same op
//                           (via execute's approveToken/approveFunc). Pay this op with the wallet's BNB
//                           (no USE_PAYMASTER) or sponsor it with USE_PAYMASTER=1 PAYMASTER_MODE=2 (FREE).
// The hardhat signer (PRIVATE_KEY) must be the paymaster owner: it signs paymasterAndData.
const USE_PAYMASTER = process.env.USE_PAYMASTER === "1" || process.env.APPROVE_PAYMASTER === "1";
const APPROVE_PAYMASTER = process.env.APPROVE_PAYMASTER === "1";
const WITH_APPROVE = process.env.WITH_APPROVE === "1";
const MODE = { GAS_AND_FEE: 0, GAS_ONLY: 1, FREE: 2 };
const ZERO = "0x0000000000000000000000000000000000000000";
const toHex = (v) => "0x" + BigInt(v).toString(16);

const second_address = "0xA69B64b4663ea5025549E8d7B90f167D6F0610B3"

//new-passkey
const SALT = 21;
const pubkeyX = "0x49bdef98691a0be4e983926fca6aff391e08434d77659a21dab20d30eff40b49";
const pubkeyY = "0x51d36ebe90418dd2525c5642ed66075ccc1fd9db8157ca16a5e870f7aa380df3";
const prefix = "0x04";
const publicKey = prefix + pubkeyX.slice(2) + pubkeyY.slice(2);

const IERC20_ABI = [
    "function totalSupply() external view returns (uint256)",
    "function balanceOf(address account) external view returns (uint256)",
    "function transfer(address recipient, uint256 amount) external returns (bool)",
    "function allowance(address owner, address spender) external view returns (uint256)",
    "function approve(address spender, uint256 amount) external returns (bool)",
    "function transferFrom(address sender, address recipient, uint256 amount) external returns (bool)",
    "event Transfer(address indexed from, address indexed to, uint256 value)",
    "event Approval(address indexed owner, address indexed spender, uint256 value)"
];

async function main() {

    const IERC20Interface = new ethers.Interface(IERC20_ABI);

    // Get the EntryPoint contract
    const EPoint = await hre.ethers.getContractAt("IEntryPoint", process.env.ENTRYPOINT);
    
    // Get the SafeHodlFactory contract
    const SafeHodlFactoryContract = await hre.ethers.getContractAt("SafeHodlFactory", process.env.SAFEHODL_FACTORY);

    // Use the function from the AccountFacet
    const AccountFacet = await hre.ethers.getContractFactory("AccountFacet");

    // Use the function from the SafeHodlFactory
    const SafeHodlFactory = await hre.ethers.getContractFactory("SafeHodlFactory");

    // Create Init Code
    var initCode = process.env.SAFEHODL_FACTORY + SafeHodlFactory.interface.encodeFunctionData("createAccount", [
        process.env.SECP256R1_VERIFIER,
        publicKey,
        SALT]).slice(2);  // its for initial account deployment


    //construct data for the token transaction
    // const ERC20data = IERC20Interface.encodeFunctionData("transfer", [second_address, 500000000]);
    // console.log({ERC20data});
    var sender;
    try {
        await EPoint.getSenderAddress(initCode);
    }
    catch (Ex) {
        sender = ethers.getAddress("0x" + Ex.data.slice(-40));
    }
    console.log({ sender });

    const codeLength = await hre.ethers.provider.getCode(sender);
    if (codeLength != "0x") {
        initCode = "0x";
    }

    // console.log("nounce", await EPoint.getNonce(sender, 0));
    const value = ethers.parseEther('0.01');

    // ---------- callData ----------
    let callData = AccountFacet.interface.encodeFunctionData("execute", [second_address, value, "0x", ZERO, "0x"]);

    // Same transaction + approve the paymaster afterwards (execute calls dest first, then approveToken)
    if (WITH_APPROVE) {
        if (!PAYMASTER_ADDRESS || !PAYMASTER_TOKEN) throw new Error("WITH_APPROVE needs PAYMASTER and PAYMASTER_TOKEN in .env");
        const approveData = IERC20Interface.encodeFunctionData("approve", [PAYMASTER_ADDRESS, ethers.MaxUint256]);
        callData = AccountFacet.interface.encodeFunctionData("execute", [
            second_address, value, "0x",                 // the real action (here: send 0.01 BNB)
            PAYMASTER_TOKEN, approveData,    // + approve the paymaster for future GAS_ONLY ops
        ]);
        console.log(`Adding approve(${PAYMASTER_ADDRESS}, max) on ${PAYMASTER_TOKEN} to this op`);
    }
    // const ERC20data = IERC20Interface.encodeFunctionData("transfer", [second_address, 500000000]);
    // callData = AccountFacet.interface.encodeFunctionData("execute", [ERC20_contract, 0, ERC20data, ZERO, "0x"]);

    // ---------- paymaster parameters ----------
    let paymaster, pmData;
    if (USE_PAYMASTER) {
        if (!PAYMASTER_ADDRESS) throw new Error("Set PAYMASTER in .env");
        paymaster = await hre.ethers.getContractAt("SafeHodlPaymaster", PAYMASTER_ADDRESS);
        const [pmSigner] = await hre.ethers.getSigners();
        if ((await paymaster.owner()).toLowerCase() !== pmSigner.address.toLowerCase())
            throw new Error(`Signer ${pmSigner.address} is not the paymaster owner; it cannot sign paymasterAndData`);

        const mode = APPROVE_PAYMASTER ? MODE.FREE : Number(process.env.PAYMASTER_MODE ?? MODE.GAS_ONLY);
        const token = PAYMASTER_TOKEN || ZERO; // default: Beldex token on BSC testnet
        let exchangeRate = 0n, fee = 0n;

        if (mode !== MODE.FREE || APPROVE_PAYMASTER) {
            if (token === ZERO) throw new Error("Set PAYMASTER_TOKEN");
            const erc20 = await hre.ethers.getContractAt("@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol:IERC20Metadata", token);
            const decimals = await erc20.decimals();
            // exchangeRate = token units per 1e18 wei (1 BNB) (example: 600 tokens per 1 BNB = 600 * 10^decimals) (in future the paymaster server can fetch the rate from a DEX)
            exchangeRate = ethers.parseUnits(process.env.PAYMASTER_RATE || "1", decimals);
            fee = BigInt(process.env.PAYMASTER_FEE || "0");

            if (APPROVE_PAYMASTER) {
                // Approve once, sponsored for free. Later ops can then pay in tokens.
                const approveData = IERC20Interface.encodeFunctionData("approve", [PAYMASTER_ADDRESS, ethers.MaxUint256]);
                callData = AccountFacet.interface.encodeFunctionData("execute", [token, 0, approveData, ZERO, "0x"]);
            } else {
                if (exchangeRate === 0n) throw new Error("Set PAYMASTER_RATE (tokens per 1 BNB)");
                const allowance = await erc20.allowance(sender, PAYMASTER_ADDRESS);
                const bal = await erc20.balanceOf(sender);
                console.log({ tokenBalance: bal.toString(), allowanceToPaymaster: allowance.toString() });
                if (allowance === 0n && WITH_APPROVE)
                    throw new Error("This op's own approve runs too late for a token-paid op. Use PAYMASTER_MODE=2 (FREE) or drop USE_PAYMASTER so the wallet pays in BNB.");
                if (allowance === 0n)
                    console.warn("WARNING: wallet has not approved the paymaster. Run once with APPROVE_PAYMASTER=1 first (the approve must be in an EARLIER op).");
            }
        }
        const validUntil = Math.floor(Date.now() / 1000) + 15 * 60; // signature valid for 15 minutes
        pmData = { token, mode, validUntil, fee, exchangeRate };
        console.log({ paymasterData: { ...pmData, fee: fee.toString(), exchangeRate: exchangeRate.toString() } });
    }

    // Builds paymasterAndData = paymaster | token | mode | validUntil | fee | exchangeRate | ownerSignature
    // The signature covers the gas fields, so this must be re-run whenever gas values change.
    async function signPaymaster(op) {
        const [pmSigner] = await hre.ethers.getSigners();
        const hash = await paymaster.getHash(op, { ...pmData, signature: "0x" });
        const signature = await pmSigner.signMessage(ethers.getBytes(hash)); // = toEthSignedMessageHash on-chain
        return ethers.solidityPacked(
            ["address", "address", "uint8", "uint48", "uint256", "uint256", "bytes"],
            [PAYMASTER_ADDRESS, pmData.token, pmData.mode, pmData.validUntil, pmData.fee, pmData.exchangeRate, signature]
        );
    }

    // ---------- fees first (the paymaster signature covers them) ----------
    const feeData = await ethers.provider.getFeeData();
    console.log({ feeData });

    const userOp = {
        sender,
        nonce: toHex(await EPoint.getNonce(sender, 0)),
        initCode,
        callData,
        paymasterAndData: "0x",
        // placeholder passkey signature, only used for gas estimation; the real one is made over userOpHash below
        signature: "0x643b8c4c46aaaf54fce00b774621525d0ea6402f8a4d344c2d2fc196b32b26098cbfccc3d902a21f601349d5956c34b02d3845d101edaea23c6080ec0287ea2300000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000160000000000000000000000000000000000000000000000000000000000000002549960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97631d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000247b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a22000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000037222c226f726967696e223a22687474703a2f2f6c6f63616c686f73743a35313733222c2263726f73734f726967696e223a66616c73657d000000000000000000",
        // generous placeholders for the estimation round
        callGasLimit: toHex(500000),
        verificationGasLimit: toHex(3000000),
        preVerificationGas: toHex(100000),
        maxFeePerGas: toHex(feeData.maxFeePerGas),
        maxPriorityFeePerGas: toHex(feeData.maxPriorityFeePerGas),
    };

    // Estimate with a VALID paymaster signature, so the token pre-charge is included in the estimate
    if (USE_PAYMASTER) userOp.paymasterAndData = await signPaymaster(userOp);

    const est = await ethers.provider.send("eth_estimateUserOperationGas", [userOp, process.env.ENTRYPOINT]);
    userOp.preVerificationGas = toHex(est.preVerificationGas);
    // +20% headroom on validation (passkey check + paymaster transferFrom)
    userOp.verificationGasLimit = toHex((BigInt(est.verificationGasLimit) * 120n) / 100n);
    userOp.callGasLimit = toHex(est.callGasLimit);

    // Gas fields changed -> re-sign paymasterAndData with the final values
    if (USE_PAYMASTER) userOp.paymasterAndData = await signPaymaster(userOp);

    // Max the EntryPoint locks up front. Verification counts x3 when a paymaster is used.
    const mul = USE_PAYMASTER ? 3n : 1n;
    const prefund = BigInt(userOp.maxFeePerGas) *
        (BigInt(userOp.callGasLimit) + BigInt(userOp.verificationGasLimit) * mul + BigInt(userOp.preVerificationGas));
    console.log(`Prefund: ${ethers.formatEther(prefund)} BNB ${USE_PAYMASTER ? "(from the paymaster deposit)" : "(from the wallet)"}`);
    if (USE_PAYMASTER) {
        const pmDeposit = await EPoint.balanceOf(PAYMASTER_ADDRESS);
        if (pmDeposit < prefund) console.warn(`WARNING: paymaster deposit ${ethers.formatEther(pmDeposit)} < prefund (AA31). Run addPaymasterDeposit.js`);
    }

    // The passkey must sign THIS hash (it covers paymasterAndData), then put the result in data.json "signature"
    const userOpHash = await EPoint.getUserOpHash(userOp);
    console.log({ userOp });
    console.log({ userOpHash });

    const jsonString = JSON.stringify(userOp, null, 2); // Pretty print with 2 spaces
    const fileName = 'data.json';
    fs.writeFileSync(fileName, jsonString, 'utf8');
    console.log(`JSON file "${fileName}" has been created successfully.`);
    return;
    const userOp2 = {
        sender: "0xE9aBa63E075921C75e38a410df9CBF8A303f218B",
        nonce: "0x0",
        initCode: "0x795b7F055dE5b1652E88EE0A6b84eabA09E7Eff5296601cd00000000000000000000000082bab0ec021a8b1064f70701daf671bacb969798000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000150000000000000000000000000000000000000000000000000000000000000041049f90a728802f31de6927158de26fafdd1354c47514796dd818003ce5604f53755f5a18fdc6576aaeec2cd1f4d9056f2f12cbcdd1580a4e894b636b7b020c6d4b00000000000000000000000000000000000000000000000000000000000000",
        callData: "0x04e745be000000000000000000000000a69b64b4663ea5025549e8d7b90f167d6f0610b3000000000000000000000000000000000000000000000000000aa87bee53800000000000000000000000000000000000000000000000000000000000000000a0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000",
        paymasterAndData: "0x",
        signature: "0xb736003ecc416f1acb681bfffa1986c7eb89de58a8d969ebc9214d8f195b915ceb219b379555f9b0250638c94ba5f24bf0a4c0f003f8fa3853a4f8c95f30945400000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000000160000000000000000000000000000000000000000000000000000000000000002549960de5880e8c687434170f6476605b8fe4aeb9a28632c7995cf3ba831d97631d0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000247b2274797065223a22776562617574686e2e676574222c226368616c6c656e6765223a22000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000037222c226f726967696e223a22687474703a2f2f6c6f63616c686f73743a35313733222c2263726f73734f726967696e223a66616c73657d000000000000000000",
        preVerificationGas: "0x110a0",
        verificationGasLimit: "0x1280d1",
        callGasLimit: "0xf35a",
        maxFeePerGas: "0x7aef40a0f",
        maxPriorityFeePerGas: "0x7aef40a0f"
      }
    console.log({ userOp2 });

    // Send the user operation to the bundler
    const opHash = await ethers.provider.send("eth_sendUserOperation", [
        userOp,
        process.env.ENTRYPOINT,
    ]);
    console.log("User Operation Hash:", opHash);

    async function getUserOperationByHash(opHash, delay = 2000) {
        for (let i = 0; true; i++) {
            const result = await ethers.provider.send("safehodl_userOperationStatus", [opHash]);
            // console.log("User Operation Hash:", result);
            if (!(result === null) && result.status) {
                if (['Cancelled', 'Reverted'].includes(result.status)) {
                    handleError(`Transaction is ${result.status}. Try again later.`);
                    return;
                }

                if (result.status === 'OnChain') {
                    console.log('Transaction completed successfully.');
                    return result.transaction;
                }
            }

            // Wait for a specified delay before retrying
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }

    try {
        const transactionHash = await getUserOperationByHash(opHash);
        console.log("transaction hash:", transactionHash);
        // const tx = await EPoint.handleOps([userOp], address0)
        // const receipt = await tx.wait();
        // console.log("receipt:", receipt);
    } catch (error) {
        console.error("Error:", error);
    }
}

// Run the main function and catch any errors
main().catch((error) => {
    console.error(error);
    process.exit(1);
});
