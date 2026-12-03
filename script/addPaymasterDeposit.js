// Tops up the paymaster's BNB deposit in the EntryPoint (used to pay bundlers for sponsored gas).
// Usage:
//   PAYMASTER=0xPaymasterAddress PAYMASTER_DEPOSIT=0.15 npx --no-install hardhat run script/addPaymasterDeposit.js
// PAYMASTER and PAYMASTER_DEPOSIT can also be set in .env (PAYMASTER_DEPOSIT defaults to 0.15).
const hre = require("hardhat");
require("dotenv").config();

async function main() {
  const { ethers } = hre;

  const paymasterAddress = process.env.PAYMASTER;
  if (!paymasterAddress) throw new Error("Set PAYMASTER (the deployed SafeHodlPaymaster address) in .env or the command line");
  if (!process.env.ENTRYPOINT) throw new Error("Set ENTRYPOINT in .env");

  const [signer] = await ethers.getSigners();
  const amount = ethers.parseEther(process.env.PAYMASTER_DEPOSIT || "0.15");

  const paymaster = await ethers.getContractAt("SafeHodlPaymaster", paymasterAddress, signer);
  const ep = await ethers.getContractAt("IEntryPoint", process.env.ENTRYPOINT);

  // Make sure the paymaster is wired to the EntryPoint we are reading from
  const pmEntryPoint = await paymaster.entryPoint();
  if (ethers.getAddress(pmEntryPoint) !== ethers.getAddress(process.env.ENTRYPOINT)) {
    throw new Error(`Paymaster uses EntryPoint ${pmEntryPoint}, but ENTRYPOINT in .env is ${process.env.ENTRYPOINT}`);
  }

  const balance = await ethers.provider.getBalance(signer.address);
  if (balance < amount) {
    throw new Error(`Signer ${signer.address} has ${ethers.formatEther(balance)} BNB, needs ${ethers.formatEther(amount)} + gas`);
  }

  const before = await ep.balanceOf(paymasterAddress);
  console.log("Signer:           ", signer.address);
  console.log("Paymaster:        ", paymasterAddress);
  console.log("Deposit before:   ", ethers.formatEther(before));

  // deposit() forwards the value to entryPoint.depositTo(paymaster)
  const tx = await paymaster.deposit({ value: amount });
  console.log("Tx:               ", tx.hash);
  await tx.wait();

  const info = await ep.getDepositInfo(paymasterAddress);
  console.log(`==deposited ${ethers.formatEther(amount)}`);
  console.log("==entryPoint deposit info:", {
    deposit: ethers.formatEther(info.deposit),
    staked: info.staked,
    stake: ethers.formatEther(info.stake),
    unstakeDelaySec: info.unstakeDelaySec.toString(),
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
