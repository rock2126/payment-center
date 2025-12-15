package org.trade.solana.service;

import com.alibaba.fastjson.JSONObject;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.rpc.RpcClient;

/**
 * SolanaJ 跟单 业务服务类
 */
public interface ISolanajFollowService {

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
	String initFollowManage(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String protocolVaultAddress, String followPoolName,
							String mainAccountId, String followAccountId, Long initialAmount, Long followCreateFee);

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
	String purchaseShares(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String tradeAccountId, String followAccountId, Long meonyAmountLong, Long sharePriceLong);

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
	String redeemShares(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String mainAccountId, String tradeAccountId, String followAccountId, Long redeemMoneyLong, Long sharePriceLong, Long profitSharingLong);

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
	String followVaultDivvy(RpcClient rpcClient, String programIdStr, String mintAddressStr, Account signer, String mainAccountId, String followAccountId, JSONObject accountDivvyMap, Long divvyMoneyLong, Long divvySharesLong, Long profitSharingLong);

}
