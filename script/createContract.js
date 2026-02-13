const { ethers } = require("ethers");
require("dotenv").config();

const SafeHodlFactoryABI = require("../artifacts/contracts/SafeHodlFactory.sol/SafeHodlFactory.json"); // Replace with your actual ABI file

// Alchemy or Infura provider
const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

const safeHodlFactoryContract = new ethers.Contract(process.env.SAFEHODL_FACTORY, SafeHodlFactoryABI.abi, wallet);

const callCreateAccount = async (verificationFacet, owner, salt) => {
    try {
        const tx = await safeHodlFactoryContract.createAccount(verificationFacet, owner, salt);
        const receipt = await tx.wait();
        console.log("Transaction successful:", receipt);
    } catch (error) {
        console.error("Error sending transaction:", error);
    }
};

// Call with required parameters
const SALT = 21;
// Owenert details
const pubkeyX = "0xd5e752f42463c4aa42555832eaf4a45d09cf767d435c921515184faaa3d9a0dd";
const pubkeyY = "0xe32013850239e4c135193aab20a35ec054065728413c0af438d8ba471622aa08";
const prefix = "0x04";
const publicKey = prefix + pubkeyX.slice(2) + pubkeyY.slice(2);
console.log({publicKey});

callCreateAccount(process.env.SECP256R1_VERIFIER, publicKey, SALT);
