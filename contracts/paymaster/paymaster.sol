// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.12;

/// @author safeHodl Team

import "@account-abstraction/contracts/core/BasePaymaster.sol";
import "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

/**
 * @title SafeHodlPaymaster
 * @dev The Paymaster sponsors the transaction and deducts an equivalent amount of tokens from the sender's account.
 * @author victor tucci (@victor-tucci)
 */
contract SafeHodlPaymaster is BasePaymaster {

    using ECDSA for bytes32;
    using UserOperationLib for UserOperation;
    using SafeERC20 for IERC20Metadata;

    enum SponsoringMode {
      GAS_AND_FEE,
      GAS_ONLY,
      FREE
    }

    struct PaymasterData {
      IERC20Metadata token;
      SponsoringMode mode;
      uint48 validUntil;
      uint256 fee;
      uint256 exchangeRate;
      bytes signature;
    }

    //calculated cost of the postOp
    uint256 constant public COST_OF_POST = 35000;
    //

    event UserOperationSponsored(address indexed sender, address indexed token, uint256 cost);

    constructor(IEntryPoint _entryPoint, address _owner) BasePaymaster(_entryPoint) {
        _transferOwnership(_owner);
    }

    /**
     * Balance of the Token
     * @notice Gets the token balance of this contract
     * @param token The address of the ERC20 token
     * @return The token balance of this contract
     */
    function balanceOfToken(IERC20Metadata token) external view returns(uint256){
        return token.balanceOf(address(this));
    }

    /**
     * withdraw tokens.
     * @param token the token deposit to withdraw
     * @param target address to send to
     * @param amount amount to withdraw
     */
    function withdrawTokensTo(IERC20Metadata token, address target, uint256 amount) public {
        require(owner() == msg.sender, "CP00: only owner can withdraw tokens");
        token.safeTransfer(target, amount);
    }

    function pack(UserOperation calldata userOp) internal pure returns (bytes32) {
        return keccak256(abi.encode(
            userOp.sender,
            userOp.nonce,
            keccak256(userOp.initCode),
            keccak256(userOp.callData),
            userOp.callGasLimit,
            userOp.verificationGasLimit,
            userOp.preVerificationGas,
            userOp.maxFeePerGas,
            userOp.maxPriorityFeePerGas
        ));
    }

    /**
     * return the hash we're going to sign off-chain (and validate on-chain)
     * this method is called by the off-chain service, to sign the request.
     * it is called on-chain from the validatePaymasterUserOp, to validate the signature.
     * note that this signature covers all fields of the UserOperation, except the "paymasterAndData",
     * which will carry the signature itself.
     */
    function getHash(UserOperation calldata userOp, PaymasterData memory paymasterData)
    public view returns (bytes32) {
        return keccak256(abi.encode(
            pack(userOp),
            block.chainid,
            address(this),
            address(paymasterData.token),
            paymasterData.mode,
            paymasterData.validUntil,
            paymasterData.fee,
            paymasterData.exchangeRate
        ));
    }

    function parsePaymasterAndData(bytes calldata paymasterAndData)
    public pure returns (PaymasterData memory) {
        IERC20Metadata token = IERC20Metadata(address(bytes20(paymasterAndData[20:40])));
        SponsoringMode mode = SponsoringMode(uint8(bytes1(paymasterAndData[40:41])));
        uint48 validUntil = uint48(bytes6(paymasterAndData[41:47]));
        uint256 fee = uint256(bytes32(paymasterAndData[47:79]));
        uint256 exchangeRate = uint256(bytes32(paymasterAndData[79:111]));
        bytes memory signature = bytes(paymasterAndData[111:]);
        return PaymasterData(token, mode, validUntil, fee, exchangeRate, signature);
    }

    /**
     * @notice Converts a native gas cost into the token amount charged to the user
     * @param nativeCost Cost in native coin (wei)
     * @param exchangeRate Tokens per 1e18 wei, as signed by the paymaster signer
     * @param fee Flat fee in tokens (only applied in GAS_AND_FEE mode)
     * @param mode Sponsoring mode
     */
    function _tokenCost(uint256 nativeCost, uint256 exchangeRate, uint256 fee, SponsoringMode mode)
    internal pure returns (uint256 cost) {
        cost = (nativeCost * exchangeRate) / 1e18;
        if (mode == SponsoringMode.GAS_AND_FEE) cost += fee;
    }

    /**
     * Verify our external signer signed this request and decode paymasterData.
     * paymasterAndData layout:
     *   [0:20]    paymaster address
     *   [20:40]   token address
     *   [40:41]   sponsoring mode
     *   [41:47]   validUntil
     *   [47:79]   fee
     *   [79:111]  exchangeRate
     *   [111:]    signature (64 or 65 bytes)
     *
     * For GAS_AND_FEE / GAS_ONLY the worst-case token cost is pulled from the account here,
     * during validation, and the unused part is refunded in postOp. This guarantees the paymaster
     * is paid even if the user's execution reverts or revokes/spends the allowance.
     * Requirements: the account must have approved this paymaster BEFORE the UserOp (an approve
     * made inside the same UserOp's execution runs too late), and this paymaster must be staked
     * in the EntryPoint (ERC-7562: it touches token storage during validation).
     */
    function _validatePaymasterUserOp(UserOperation calldata userOp, bytes32 userOpHash, uint256 maxCost)
    internal virtual override returns (bytes memory context, uint256 validationData){
        (userOpHash);

        PaymasterData memory paymasterData = parsePaymasterAndData(userOp.paymasterAndData);
        require(paymasterData.signature.length == 64 || paymasterData.signature.length == 65, "CP01: invalid signature length in paymasterAndData");

        bytes32 _hash = getHash(userOp, paymasterData).toEthSignedMessageHash();
        if (owner() != _hash.recover(paymasterData.signature)) {
            return ("", _packValidationData(true, paymasterData.validUntil, 0));
        }

        bytes memory _context = _preChargeAndBuildContext(userOp, paymasterData, maxCost);

        return (_context, _packValidationData(false, paymasterData.validUntil, 0));
    }

    /**
     * @dev Pulls the worst-case token cost from the account (unless FREE) and builds the postOp context.
     *      Split out of _validatePaymasterUserOp to avoid stack-too-deep.
     */
    function _preChargeAndBuildContext(
        UserOperation calldata userOp,
        PaymasterData memory paymasterData,
        uint256 maxCost
    ) internal returns (bytes memory) {
        // Gas: FREE ops need no settlement. An empty context makes the EntryPoint skip postOp entirely.
        if (paymasterData.mode == SponsoringMode.FREE) return "";

        address account = userOp.getSender();

        // Worst case: full prefund + postOp overhead at maxFeePerGas.
        uint256 preCharge = _tokenCost(
            maxCost + COST_OF_POST * userOp.maxFeePerGas,
            paymasterData.exchangeRate,
            paymasterData.fee,
            paymasterData.mode
        );
        paymasterData.token.safeTransferFrom(account, address(this), preCharge);

        // Gas: the effective gas price is resolved in postOp, NOT here. Reading block.basefee
        // during validation is a forbidden opcode under ERC-7562 (OP-011), so bundlers would
        // reject any op whose maxFeePerGas != maxPriorityFeePerGas.
        return abi.encode(
            account,
            paymasterData.token,
            paymasterData.mode,
            paymasterData.fee,
            paymasterData.exchangeRate,
            preCharge,
            userOp.maxFeePerGas,
            userOp.maxPriorityFeePerGas
        );
    }

    /**
     * @dev Effective gas price of the op (same formula as UserOperationLib.gasPrice).
     *      Only called from postOp (execution phase), where BASEFEE is allowed.
     */
    function _effectiveGasPrice(uint256 maxFeePerGas, uint256 maxPriorityFeePerGas) internal view returns (uint256) {
        if (maxFeePerGas == maxPriorityFeePerGas) return maxFeePerGas;
        return Math.min(maxFeePerGas, maxPriorityFeePerGas + block.basefee);
    }

    /**
     * @dev Token amount owed for the actual gas used, capped at the pre-charge.
     *      Split out of _postOp to avoid stack-too-deep.
     */
    function _actualTokenCost(bytes calldata context, uint256 actualGasCost) internal view returns (uint256) {
        (, , SponsoringMode sponsoringMode, uint256 fee, uint256 exchangeRate, uint256 preCharge,
            uint256 maxFeePerGas, uint256 maxPriorityFeePerGas) =
            abi.decode(context, (address, IERC20Metadata, SponsoringMode, uint256, uint256, uint256, uint256, uint256));
        uint256 gasPrice = _effectiveGasPrice(maxFeePerGas, maxPriorityFeePerGas);
        return Math.min(
            _tokenCost(actualGasCost + COST_OF_POST * gasPrice, exchangeRate, fee, sponsoringMode),
            preCharge
        );
    }

    /**
     * Settle the actual cost against the pre-charge and refund the difference.
     * Only called for GAS_AND_FEE / GAS_ONLY (FREE returns an empty context).
     */
    function _postOp(PostOpMode mode, bytes calldata context, uint256 actualGasCost) internal override {
        (address account, IERC20Metadata token, , , , uint256 preCharge) =
            abi.decode(context, (address, IERC20Metadata, SponsoringMode, uint256, uint256, uint256));

        uint256 actualTokenCost = _actualTokenCost(context, actualGasCost);

        // If the first postOp call reverted (e.g. the refund transfer failed), keep the full
        // pre-charge rather than reverting again, which would fail the whole bundle.
        if (mode != PostOpMode.postOpReverted) {
            uint256 refund = preCharge - actualTokenCost;
            if (refund > 0) token.safeTransfer(account, refund);
        } else {
            actualTokenCost = preCharge;
        }
        emit UserOperationSponsored(account, address(token), actualTokenCost);
    }
}