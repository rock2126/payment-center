package org.trade.solana.test;

import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.rpc.RpcException;
import org.springblade.core.tool.api.R;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Profile;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import org.trade.solana.entity.RechargeSolanaEntity;
import org.trade.solana.enums.RechargeSolanaStatus;
import org.trade.solana.service.IRechargeSolanaService;
import org.trade.solana.service.ISolanajTradeService;
import org.trade.solana.service.ITradeSolanaSyncService;
import org.trade.solana.utils.SolanajConnectUtil;
import org.trade.solana.utils.SolanajUtil;
import org.trade.solana.vo.AccountVO;

import java.math.BigDecimal;
import java.math.RoundingMode;

/**
 * 链上充值（仅供 devnet 手动测试用，未鉴权 + 在 blade.secure.skip-url 白名单里，
 * 绝不能带进生产环境，故只在 dev/test profile 下注册这个 controller）
 */
@RestController
@RequestMapping("recharge")
@Profile({"dev", "test"})
public class RechargeSwapController {

	@Autowired
	private ISolanajTradeService solanajTradeService;
	@Autowired
	private ITradeSolanaSyncService tradeSolanaSyncService;
	@Autowired
	private IRechargeSolanaService rechargeSolanaService;

	/**
	 * SWAP充值回调
	 * @param toAddress
	 * @param amount
	 * @return
	 */
	@GetMapping("/swap")
	public R rechargeSwap(String toAddress, Long amount) throws RpcException {
		String programId = "2EAJnpEMMLkCWoH6QerG49XquE6j6gH2XRqSqDqLyDrp";
		String mintAddress = "Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr";
		// 调用合约转账
		Account signer = SolanajUtil.walletPrivateKey();
		String signature = solanajTradeService.recharge(
			SolanajConnectUtil.connectDevnet(),    // devnet开发网
			programId,    // 合约程序地址
			mintAddress,    // Mint代币地址
			signer,    // 签名
			toAddress,    // 转账地址
			amount        // 金额
		);
		// 根据钱包查询账户信息
		AccountVO account = tradeSolanaSyncService.queryTradeAccount(toAddress);

		// 记录转账
		RechargeSolanaEntity rechargeSolana = new RechargeSolanaEntity();
		rechargeSolana.setMoney(new BigDecimal(amount).multiply(new BigDecimal("0.000001")));
		rechargeSolana.setPreTokenBalances(account.getMoney());
		rechargeSolana.setPostTokenBalances(account.getMoney().add(rechargeSolana.getMoney()));
		rechargeSolana.setTradeAccountId(account.getId());
		rechargeSolana.setAccountGroupId(account.getAccountGroupId());
		rechargeSolana.setNetworkRpc("https://api.devnet.solana.com");
		rechargeSolana.setNetworkWs("wss://api.devnet.solana.com");
		rechargeSolana.setProgramId(programId);
		rechargeSolana.setMintAddress(mintAddress);
		rechargeSolana.setMintDecimals(6);
		rechargeSolana.setSignature(signature);
		rechargeSolana.setStatus(RechargeSolanaStatus.LISTENER_CREATE);

		boolean save = rechargeSolanaService.save(rechargeSolana);
		return R.status(save);
	}

}
