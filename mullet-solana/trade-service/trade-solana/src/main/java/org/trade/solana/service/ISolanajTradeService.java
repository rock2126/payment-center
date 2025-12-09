package org.trade.solana.service;

import com.alibaba.fastjson.JSONObject;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.rpc.RpcClient;

/**
 * SolanaJ 业务服务类
 */
public interface ISolanajTradeService {

	/**
	 * 初始化LB池
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param lbPoolId
	 * @return
	 */
	String initLB(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String lbPoolId);

	/**
	 * 初始化用户资金账户
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @return
	 */
	String initAccount(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId);

	/**
	 * 初始化持仓单
	 * @param rpcClient
	 * @param programIdStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 * @return
	 */
	String initBagOrder(RpcClient rpcClient, String programIdStr, Account signer, String tradeAccountId, String bagOrderId);

	/**
	 * 关闭持仓单
	 * @param rpcClient
	 * @param programIdStr
	 * @param signer
	 * @param tradeAccountId
	 * @param bagOrderId
	 * @return
	 */
	String closeBagOrder(RpcClient rpcClient, String programIdStr, Account signer, String tradeAccountId, String bagOrderId);

	/**
	 * 充值
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param toAddressStr
	 * @param amount
	 * @return
	 */
	String recharge(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String toAddressStr, Long amount);

	/**
	 * 出金
	 * @param rpcClient
	 * @param programIdStr
	 * @param mintAddressStr
	 * @param signer
	 * @param tradeAccountId
	 * @param toAddress
	 * @param amount
	 * @return
	 */
	String withdraw(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String toAddress, Long amount);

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
	 * @return
	 */
	String tradeing(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String bagOrderId, String lbPoolId, JSONObject syncInfoJson, Integer mintDecimals, String protocolVaultAddress);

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
	 * @return
	 */
	String addSubMargin(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String bagOrderId, String lbPoolId, long amount);

}
