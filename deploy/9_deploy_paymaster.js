const hre = require("hardhat");

// The paymaster pulls tokens from the account during validation, so ERC-7562 requires it to be
// staked in the EntryPoint. It also needs an ETH deposit there to pay for gas.
// Optional env overrides (in ETH / seconds):
//   PAYMASTER_STAKE        default 0.1
//   PAYMASTER_UNSTAKE_DELAY default 86400 (1 day; most bundlers require >= 1 day)
//   PAYMASTER_DEPOSIT      default 0.1
async function main() {
  const [signer] = await hre.ethers.getSigners();
  const address = await signer.getAddress();
  const entrypoint = process.env.ENTRYPOINT;
  const args = [entrypoint, address];
  console.log({ args });

  const stake = hre.ethers.parseEther(process.env.PAYMASTER_STAKE || "0.1");
  const unstakeDelay = Number(process.env.PAYMASTER_UNSTAKE_DELAY || 86400);
  const deposit = hre.ethers.parseEther(process.env.PAYMASTER_DEPOSIT || "0.1");

  // Deploy SafeHodlPaymaster
  const SafeHodlPaymaster = await hre.ethers.deployContract("SafeHodlPaymaster", args);
  const safeHodlPaymaster = await SafeHodlPaymaster.waitForDeployment();
  console.log("==safeHodlPaymaster addr= : ", safeHodlPaymaster.target);

  // Stake (onlyOwner) so bundlers accept validation-time token transfers
  await (await safeHodlPaymaster.addStake(unstakeDelay, { value: stake })).wait();
  console.log(`==staked ${hre.ethers.formatEther(stake)} with unstakeDelay ${unstakeDelay}s`);

  // Deposit ETH used by the EntryPoint to pay for sponsored gas
  await (await safeHodlPaymaster.deposit({ value: deposit })).wait();
  console.log(`==deposited ${hre.ethers.formatEther(deposit)}`);

  const ep = await hre.ethers.getContractAt("IEntryPoint", entrypoint);
  const info = await ep.getDepositInfo(safeHodlPaymaster.target);
  console.log("==entryPoint deposit info: ", {
    deposit: hre.ethers.formatEther(info.deposit),
    staked: info.staked,
    stake: hre.ethers.formatEther(info.stake),
    unstakeDelaySec: info.unstakeDelaySec,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
