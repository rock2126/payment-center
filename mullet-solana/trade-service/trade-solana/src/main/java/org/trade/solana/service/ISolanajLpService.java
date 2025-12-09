package org.trade.solana.service;

/**
 * SolanaJ LP 业务服务类
 */
public interface ISolanajLpService {

	/**
	 * LP池赎回链上执行
	 * @param address
	 * @param audit
	 * @return
	 */
	String lpRedeemExecute(String address, Boolean audit);

}
