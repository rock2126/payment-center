package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSONObject;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.core.AccountMeta;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.programs.SystemProgram;
import org.p2p.solanaj.programs.TokenProgram;
import org.p2p.solanaj.rpc.RpcClient;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.service.ISolanajFollowService;
import org.trade.solana.utils.JavaToRustUtil;
import org.trade.solana.utils.SolanajUtil;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * SolanaJ 跟单业务实现类
 */
@Slf4j
@Service
public class SolanajFollowServiceImpl implements ISolanajFollowService {

	@Autowired
	private BladeRedis bladeRedis;

	/**
	 * 初始化跟单池
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param protocolVaultAddress
	 * @param followPoolName
	 * @param mainAccountId
	 * @param followAccountId
	 * @param initialAmount
	 * @param followCreateFee
	 * @return
	 */
	@Override
	public String initFollowManage(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String protocolVaultAddress, String followPoolName,
								   String mainAccountId, String followAccountId, Long initialAmount, Long followCreateFee) {
		try {
			PublicKey programId = new PublicKey(programIdStr);	// 合约地址
			PublicKey mintAddress = new PublicKey(mintAddressStr);	// 代币地址

			PublicKey protocolVault = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(protocolVaultAddress), mintAddress);	// 协议金库
			// 跟单主账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress mainAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), mainAccountId.getBytes()), programId);
			// 跟单交易账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress followAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), followAccountId.getBytes()), programId);

			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(followAccountId));
			params.add(JavaToRustUtil.toBytes(mainAccountId));
			params.add(JavaToRustUtil.toBytes(followPoolName));
			params.add(JavaToRustUtil.toBytes(initialAmount));
			params.add(JavaToRustUtil.toBytes(followCreateFee));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(mintAddress, false, true), // 代币地址
				new AccountMeta(protocolVault, false, true), // 协议金库地址
				new AccountMeta(mainAccountPda.getAddress(), false, true), // 跟单主账户
				new AccountMeta(followAccountPda.getAddress(), false, true), // 跟单交易账户
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "init_follow_pool", params, accounts, signer);
			log.info("初始化用户资金账户已发送: {}", signature);

			return signature;
		} catch (Exception e) {
			log.error("初始化用户资金账户异常：", e);
		}
		return null;
	}

	/**
	 * 申购功能 - 用户购买份额
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @param followAccountId
	 * @param meonyAmountLong
	 * @param sharePriceLong
	 * @return
	 */
	@Override
	public String purchaseShares(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String followAccountId, Long meonyAmountLong, Long sharePriceLong) {
		try {
			PublicKey programId = new PublicKey(programIdStr);	// 合约地址
			PublicKey mintAddress = new PublicKey(mintAddressStr);	// 代币地址

			// 跟单用户账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress tradeAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()), programId);
			// 跟单金库账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress followAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), followAccountId.getBytes()), programId);

			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(followAccountId));
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(meonyAmountLong));
			params.add(JavaToRustUtil.toBytes(sharePriceLong));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(mintAddress, false, true), // 代币地址
				new AccountMeta(tradeAccountPda.getAddress(), false, true), // 跟单用户账户
				new AccountMeta(followAccountPda.getAddress(), false, true), // 跟单金库账户
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "purchase_shares", params, accounts, signer);
			log.info("申购份额已发送: {}", signature);

			return signature;
		} catch (Exception e) {
			log.error("申购份额异常：", e);
		}
		return null;
	}

	/**
	 * 赎回功能 - 用户用份额换回
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param mainAccountId
	 * @param tradeAccountId
	 * @param followAccountId
	 * @param redeemMoneyLong
	 * @param sharePriceLong
	 * @param profitSharingLong
	 * @return
	 */
	@Override
	public String redeemShares(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String mainAccountId, String tradeAccountId, String followAccountId, Long redeemMoneyLong, Long sharePriceLong, Long profitSharingLong) {
		try {
			PublicKey programId = new PublicKey(programIdStr);	// 合约地址
			PublicKey mintAddress = new PublicKey(mintAddressStr);	// 代币地址

			// 跟单主账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress mainAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), mainAccountId.getBytes()), programId);
			// 跟单用户账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress tradeAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()), programId);
			// 跟单金库账户 PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress followAccountPda = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), followAccountId.getBytes()), programId);

			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(mainAccountId));
			params.add(JavaToRustUtil.toBytes(followAccountId));
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(redeemMoneyLong));
			params.add(JavaToRustUtil.toBytes(sharePriceLong));
			params.add(JavaToRustUtil.toBytes(profitSharingLong));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(mintAddress, false, true), // 代币地址
				new AccountMeta(mainAccountPda.getAddress(), false, true), // 跟单主账户
				new AccountMeta(followAccountPda.getAddress(), false, true), // 跟单金库账户
				new AccountMeta(tradeAccountPda.getAddress(), false, true), // 跟单用户账户
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "redeem_shares", params, accounts, signer);
			log.info("赎回份额已发送: {}", signature);

			return signature;
		} catch (Exception e) {
			log.error("赎回份额异常：", e);
		}
		return null;
	}

	/**
	 * 跟单金库分发
	 * @param rpcClient
	 * @param programIdStr
	 * @param signer
	 * @param mainAccountId
	 * @param followAccountId
	 * @param accountDivvyMap
	 * @param divvyMoneyLong
	 * @param divvySharesLong
	 * @param profitSharingLong
	 * @return
	 */
	@Override
	public String followVaultDivvy(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String mainAccountId, String followAccountId, JSONObject accountDivvyMap, Long divvyMoneyLong, Long divvySharesLong, Long profitSharingLong) {

		// TODO 批量分发，待完善

		return null;
	}

}
