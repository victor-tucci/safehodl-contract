const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
require("dotenv").config();

async function main() {
    const EPoint = await hre.ethers.getContractAt("IEntryPoint", process.env.ENTRYPOINT);
    // Load the UserOperation from data.json (override with USEROP_FILE=path/to/op.json)
    const userOpFile = process.env.USEROP_FILE || path.join(__dirname, "..", "data.json");
    const userOp2 = JSON.parse(fs.readFileSync(userOpFile, "utf8"));
    console.log(`Loaded UserOperation from ${userOpFile} (sender ${userOp2.sender}, nonce ${userOp2.nonce})`);
    // console.log({ userOp2 });
    // const userOpHash = await EPoint.getUserOpHash(userOp2);
    // console.log("User Operation Hash:", userOpHash);
    
    // // Send the user operation to the bundler
    const opHash = await ethers.provider.send("eth_sendUserOperation", [
        userOp2,
        process.env.ENTRYPOINT,
    ]);
    console.log("User Operation Hash:", opHash);

    async function getUserOperationByHash(opHash, delay = 20000) {
        for (let i = 0; true; i++) {
            const result = await ethers.provider.send("safehodl_userOperationStatus", [opHash]);
            // console.log("User Operation Hash:", result);
            if (!(result === null) && result.status) {
                if (['Cancelled', 'Reverted'].includes(result.status)) {
                    console.log(`Transaction is ${result.status}. Try again later.`);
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
        // const tx = await EPoint.handleOps([userOp2], "0xb87a472325C42BfC137499539C1A966Bce9ce10A")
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
