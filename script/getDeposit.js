// Shows how much native coin an address has deposited in the EntryPoint (plus its stake info).
// Usage:
//   ADDRESS=0xYourAddress npx --no-install hardhat run script/getDeposit.js
//   (without ADDRESS it uses the "sender" from data.json)
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
  const { ethers } = hre;
  let address = process.env.ADDRESS || process.env.PAYMASTER;
  if (!address) {
    const op = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "data.json"), "utf8"));
    address = op.sender;
  }
  address = ethers.getAddress(address);

  const ep = await ethers.getContractAt("IEntryPoint", process.env.ENTRYPOINT);
  const info = await ep.getDepositInfo(address);
  const walletBalance = await ethers.provider.getBalance(address);

  console.log("EntryPoint:     ", process.env.ENTRYPOINT);
  console.log("Address:        ", address);
  console.log("Deposit:        ", ethers.formatEther(info.deposit));
  console.log("Staked:         ", info.staked);
  console.log("Stake:          ", ethers.formatEther(info.stake));
  console.log("Unstake delay:  ", info.unstakeDelaySec.toString(), "s");
  console.log("Withdraw time:  ", info.withdrawTime.toString());
  console.log("Address balance:", ethers.formatEther(walletBalance), "(native coin held by the address itself, not in the EntryPoint)");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
