package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSONObject;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.core.AccountMeta;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.programs.AssociatedTokenProgram;
import org.p2p.solanaj.programs.SystemProgram;
import org.p2p.solanaj.programs.TokenProgram;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.service.ISolanajTradeService;
import org.trade.solana.utils.JavaToRustUtil;
import org.trade.solana.utils.SolanajUtil;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * SolanaJ 交易业务实现类
 */
@Slf4j
@Service
public class SolanajTradeServiceImpl implements ISolanajTradeService {

	// 交易品种LB池
	String TRADE_SYMBOL_LB_POOL = "trade:symbol:lb-pool";

	@Autowired
	private BladeRedis bladeRedis;

	/**
	 * 初始化LB池
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param lbPoolId
	 */
	@Override
	public String initLB(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String lbPoolId) {
		try {
			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(
				List.of("token-LB".getBytes(), lbPoolId.getBytes()),
				programId
			);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(lbPoolId));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(pda.getAddress(), false, true), // 地址查找账户
				new AccountMeta(mintAddress, false, true), // 源Token账户
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "init_lb", params, accounts, signer);
			log.info("初始化LB池已发送: {}", signature);

			return pda.getAddress().toBase58();
		} catch (Exception e) {
			log.error("初始化LB池异常! ", e);
		}
		return null;
	}

	/**
	 * 初始化用户资金账户
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @return
	 */
	@Override
	public String initAccount(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId) {
		try {
			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(
				List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()),
				programId
			);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(pda.getAddress(), false, true), // 地址查找账户
				new AccountMeta(mintAddress, false, true), // 源Token账户
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "init_account", params, accounts, signer);
			log.info("初始化用户资金账户已发送: {}", signature);

			return pda.getAddress().toBase58();
		} catch (Exception e) {
			log.error("初始化用户资金账户异常：", e);
		}
		return null;
	}

	/**
	 * 初始化持仓单
	 * @param rpcClient
	 * @param programIdStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 */
	@Override
	public String initBagOrder(RpcClient rpcClient, String programIdStr, Account signer, String tradeAccountId, String bagOrderId) {
		String signature = null;
		try {
			PublicKey programId = new PublicKey(programIdStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(
				List.of("bagOrder".getBytes(), tradeAccountId.getBytes(), bagOrderId.getBytes()),
				programId
			);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(bagOrderId));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(pda.getAddress(), false, true), // 地址查找账户
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "init_bag_order", params, accounts, signer);
			log.info("初始化持仓单已发送: {}", signature);
		} catch (Exception e) {
			log.error("初始化持仓单异常! ", e);
		}
		return signature;
	}

	/**
	 * 关闭持仓单
	 * @param rpcClient
	 * @param programIdStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 */
	@Override
	public String closeBagOrder(RpcClient rpcClient, String programIdStr, Account signer, String tradeAccountId, String bagOrderId) {
		String signature = null;
		try {
			PublicKey programId = new PublicKey(programIdStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(
				List.of("bagOrder".getBytes(), tradeAccountId.getBytes(), bagOrderId.getBytes()),
				programId
			);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(bagOrderId));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(pda.getAddress(), false, true), // 地址查找账户
				new AccountMeta(signer.getPublicKey(), true, true) // 所有者（需签名）
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "close_bag_order", params, accounts, signer);
			log.info("关闭持仓单已发送: {}", signature);
		} catch (Exception e) {
			log.error("关闭持仓单异常! ", e);
		}
		return signature;
	}

	/**
	 * 充值
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param toAddressStr
	 * @param amount
	 */
	@Override
	public String recharge(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String toAddressStr, Long amount) {
		String signature = null;
		try {
			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);
			PublicKey toAddress = new PublicKey(toAddressStr);

			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(amount));
			// 传递账户
			PublicKey fromKey = rpcClient.getApi().getTokenAccountsByOwner(signer.getPublicKey(), mintAddress);
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(mintAddress, false, true), // 源Token账户
				new AccountMeta(fromKey, false, true),    // 发送Token账户
				new AccountMeta(toAddress, false, true),    // 目标Token账户
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false) // 添加缺失的系统程序
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "recharge", params, accounts, signer);
			log.info("充值交易已发送: {}", signature);
		} catch (RpcException e) {
			log.error("充值交易异常! ", e);
		}
		return signature;
	}

	/**
	 * 出金
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @param toAddress
	 * @param amount
	 */
	@Override
	public String withdraw(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String toAddress, Long amount) {
		String signature = null;
		try {
			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(
				List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()),
				programId
			);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(amount));
			// 传递账户
//			PublicKey toKey = new PublicKey(toAddress);
			PublicKey toKey = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(toAddress), mintAddress);
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(mintAddress, false, true), // 源Token账户
				new AccountMeta(pda.getAddress(), false, true),    // 发送Token账户
				new AccountMeta(toKey, false, true),    // 目标Token账户
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(AssociatedTokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的系统程序
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "withdraw", params, accounts, signer);
			log.info("出金交易已发送: {}", signature);
		} catch (Exception e) {
			// TODO 记录失败，出金回滚
			log.error("出金交易异常! ", e);
		}
		return signature;
	}

	/**
	 * 成交记录
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 * @param lbPoolId
	 * @param syncInfoJson
	 * @param mintDecimals
	 * @param protocolVaultAddress
	 */
	@Override
	public String tradeing(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String bagOrderId, String lbPoolId,
						   JSONObject syncInfoJson, Integer mintDecimals, String protocolVaultAddress) {
		String signature = null;
		try {
			// TODO 校验链上账户信息和链下账户信息是否一致
			// TODO 校验链上持仓信息和链下持仓信息是否一致

			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);
			PublicKey protocolVault = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(protocolVaultAddress), mintAddress);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pdaLbPool = PublicKey.findProgramAddress(List.of("token-LB".getBytes(), lbPoolId.getBytes()), programId);
			PublicKey.ProgramDerivedAddress pdaTradeAccount = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()), programId);
			PublicKey.ProgramDerivedAddress pdaBagOrder = PublicKey.findProgramAddress(List.of("bagOrder".getBytes(), tradeAccountId.getBytes(), bagOrderId.getBytes()),  programId);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(bagOrderId));
			params.add(JavaToRustUtil.toBytes(lbPoolId));	// LB池ID
			// 创建订单
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getString("trade_record")));
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getString("order_mode")));           // 订单模式
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getString("symbol")));       		// 交易品种
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getString("buy_or_sell")));         // Buy/Sell
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("order_volume")));        // 订单手数
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getString("margin_type")));         // 保证金类型
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("base_margin")));  	// 基础保证金
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("order_margin")));  	// 订单保证金
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("start_price")));  	// 开仓均价
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getInteger("leverage_multiple")));      // 杠杆倍数
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("transaction_fee")));        // 手续费
			params.add(JavaToRustUtil.toBytes(syncInfoJson.getDoubleValue("inventory_fee")));          // 库存费
			long profit = syncInfoJson.getBigDecimal("profit").multiply(new BigDecimal("10").pow(mintDecimals)).longValue();
			params.add(JavaToRustUtil.toBytes(profit)); // 盈亏
			long margin = syncInfoJson.getBigDecimal("margin").multiply(new BigDecimal("10").pow(mintDecimals)).longValue();
			params.add(JavaToRustUtil.toBytes(margin)); // 保证金
			long tradeFee = syncInfoJson.getBigDecimal("trade_fee").multiply(new BigDecimal("10").pow(mintDecimals)).longValue();
			params.add(JavaToRustUtil.toBytes(tradeFee)); // 交易费

			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(mintAddress, false, true), // mint代币账户
				new AccountMeta(protocolVault, false, true), // TODO 协议金库
				new AccountMeta(pdaLbPool.getAddress(), false, true), // LB池 PDA
				new AccountMeta(pdaTradeAccount.getAddress(), false, true), // 交易账户 PDA
				new AccountMeta(pdaBagOrder.getAddress(), false, true), // 持仓单 PDA
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的Token系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "tradeing", params, accounts, signer);
			log.info("成交记录已发送: {}", signature);
		} catch (Exception e) {
			log.error("成交记录异常! ", e);
		}
		return signature;
	}

	/**
	 * 添加/减少保证金
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 * @param lbPoolId
	 * @param amount
	 */
	@Override
	public String addSubMargin(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String bagOrderId, String lbPoolId, long amount) {
		String signature = null;
		try {
			PublicKey programId = new PublicKey(programIdStr);
			PublicKey mintAddress = new PublicKey(mintAddressStr);

			// PDA 的派生种子（seeds）
			PublicKey.ProgramDerivedAddress pdaLbPool = PublicKey.findProgramAddress(List.of("token-LB".getBytes(), lbPoolId.getBytes()), programId);
			PublicKey.ProgramDerivedAddress pdaTradeAccount = PublicKey.findProgramAddress(List.of("token-tradeAccount".getBytes(), tradeAccountId.getBytes()), programId);
			PublicKey.ProgramDerivedAddress pdaBagOrder = PublicKey.findProgramAddress(List.of("bagOrder".getBytes(), tradeAccountId.getBytes(), bagOrderId.getBytes()),  programId);
			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(JavaToRustUtil.toBytes(tradeAccountId));
			params.add(JavaToRustUtil.toBytes(bagOrderId));
			params.add(JavaToRustUtil.toBytes(lbPoolId));
			params.add(JavaToRustUtil.toBytes(amount));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(mintAddress, false, true), // mint代币账户
				new AccountMeta(pdaLbPool.getAddress(), false, true), // 地址查找账户
				new AccountMeta(pdaTradeAccount.getAddress(), false, true), // 地址查找账户
				new AccountMeta(pdaBagOrder.getAddress(), false, true), // 地址查找账户
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的Token系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			signature = SolanajUtil.callContract(rpcClient, programId, "add_sub_margin", params, accounts, signer);
			log.info("添加/减少保证金已发送: {}", signature);
		} catch (Exception e) {
			log.error("添加/减少保证金异常! ", e);
		}
		return signature;
	}
}
