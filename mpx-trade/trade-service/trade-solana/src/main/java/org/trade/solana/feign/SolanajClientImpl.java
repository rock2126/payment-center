package org.trade.solana.feign;

import io.swagger.v3.oas.annotations.Hidden;
import lombok.AllArgsConstructor;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import org.springblade.core.secure.annotation.PreAuth;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.rpc.Cluster;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;
import org.springblade.core.tenant.annotation.NonDS;
import org.springblade.core.tool.api.R;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RestController;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.enums.SyncSolanaStatus;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.ISolanajLpService;
import org.trade.solana.service.ISolanajTradeService;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.utils.SolanajConnectUtil;
import org.trade.solana.utils.SolanajUtil;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.vo.InitLbPoolVO;
import org.trade.solana.vo.InitTradeAddressVO;
import org.trade.solana.vo.LpRedeemExecuteVO;
import org.trade.solana.vo.privy.PrivyWalletCreateRequest;
import org.trade.solana.vo.privy.PrivyWalletCreateResponse;
import org.trade.solana.vo.funds.CreateWalletResultVO;
import org.trade.solana.vo.funds.CreateWalletVO;

import java.math.BigDecimal;
import java.util.List;

/**
 * SolanaJ Feign接口类
 */
@Slf4j
@NonDS
@Hidden
@RestController
@RequiredArgsConstructor
@AllArgsConstructor
public class SolanajClientImpl implements ISolanajClient {

	@Autowired
	private ISolanajTradeService solanajTradeService;
	@Autowired
	private ISolanajLpService solanajLpService;
	@Autowired
	private ISyncSolanaService syncSolanaService;
	@Autowired
	private ICfWorkersApiService cfWorkersApiService;
	@Autowired
	private org.trade.solana.service.IPrivyTransactionService privyTransactionService;

	/**
	 * 初始化用户资金账户
	 * @param initTradeAddress
	 * @return
	 */
	@Override
	@PostMapping(API_PREFIX + "/initTradeAddress")
	public R<String> initTradeAddress(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody InitTradeAddressVO initTradeAddress) {
		String tradeAccountAddress = solanajTradeService.initAccount(SolanajConnectUtil.connectCustom(initTradeAddress.getConnectSolanaNet()),
			initTradeAddress.getProgramIdStr(), initTradeAddress.getMintAddressStr(), SolanajUtil.walletPrivateKey(), String.valueOf(initTradeAddress.getTradeAccountId()));
		// 充值监听已迁移到 Privy 托管钱包，由 backend 轮询处理
		return R.data(tradeAccountAddress);
	}

	/**
	 * 初始化LB池账户
	 * @param initLbPoolVO
	 * @return
	 */
	@Override
	@PostMapping(API_PREFIX + "/initLbPool")
	public R<String> initLbPool(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody InitLbPoolVO initLbPoolVO) {
		String LbAddress = solanajTradeService.initLB(SolanajConnectUtil.connectCustom(initLbPoolVO.getConnectSolanaNet()),
			initLbPoolVO.getProgramIdStr(), initLbPoolVO.getMintAddressStr(), SolanajUtil.walletPrivateKey(), String.valueOf(initLbPoolVO.getLbPoolId()));
		return R.data(LbAddress);
	}

	/**
	 * LP池赎回链上执行
	 * @param lpRedeemExecuteVO
	 * @return
	 */
	@Override
	@PostMapping(API_PREFIX + "/lpRedeemExecute")
	public R<String> lpRedeemExecute(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody LpRedeemExecuteVO lpRedeemExecuteVO) {
		String signature = solanajLpService.lpRedeemExecute(lpRedeemExecuteVO.getAddress(), lpRedeemExecuteVO.getAudit());
		return R.data(signature);
	}

	/**
	 * 确认交易
	 * @param signature
	 * @return
	 */
	@Override
	@PostMapping(API_PREFIX + "/confirmedTransaction")
	public R<Boolean> confirmedTransaction(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody String signature) {
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(Cluster.DEVNET.getEndpoint());
			ConfirmedTransaction transaction = rpcClient.getApi().getTransaction(signature);
			if (transaction != null && transaction.getMeta() != null) {
				if (transaction.getMeta().getErr() == null) {
					return R.data(true);
				} else {
					log.error("确认交易失败！{}", transaction.getMeta().getErr().toString());
				}
			}
			return R.data(false);
		} catch (RpcException e) {
			log.error("确认交易异常！", e);
			return R.status(false);
		}
	}

//	/**
//	 * 查询LP池金额
//	 * @return
//	 */
//	@Override
//	public R<BigDecimal> lpUsdcBalance() {
//		/** Solana 环境 */
//		RpcClient client = new RpcClient(Cluster.DEVNET);
//		String lpAddress = "9DpsVGhz6kbfbJTjt44nzEAvkmoTeo8ZW9XkSuhc3LLD";
//		String usdcAddress = "Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr";
//		String programId = "8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN";
//		String lpUsdcBalance = null;
//		String programPoolBalance = null;
//
//		try {
//			// LP usdc余额
//			PublicKey lpUsdcMintAddress = client.getApi().getTokenAccountsByOwner(new PublicKey(lpAddress), new PublicKey(usdcAddress));
//			lpUsdcBalance = client.getApi().getTokenAccountBalance(lpUsdcMintAddress).getUiAmountString();
//			// 智能合约 usdc余额
//			PublicKey.ProgramDerivedAddress programUsdcPool = PublicKey.findProgramAddress(List.of("usdc-pool".getBytes()), new PublicKey(programId));
//			programPoolBalance = client.getApi().getTokenAccountBalance(programUsdcPool.getAddress()).getUiAmountString();
//
//			return R.data(new BigDecimal(lpUsdcBalance).add(new BigDecimal(programPoolBalance)));
//		} catch (RpcException e) {
//			log.error(e.getMessage());
//		}
//		return R.status(false);
//	}

	/**
	 * 创建钱包
	 * @param bladeRequestedWith 请求头
	 * @param createWalletVO 创建钱包参数
	 * @return 创建结果（包含钱包地址）
	 */
	@Override
	@PreAuth("permitAll()")
	@PostMapping(API_PREFIX + "/createWallet")
	public R<CreateWalletResultVO> createWallet(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, 
			@RequestBody CreateWalletVO createWalletVO) {
		try {
			Long tradeAccountId = createWalletVO.getTradeAccountId();
			String currency = createWalletVO.getCurrency();
			
			log.info("Feign创建钱包: tradeAccountId={}, currency={}", tradeAccountId, currency);
			
			// 构建创建钱包请求
			PrivyWalletCreateRequest request = new PrivyWalletCreateRequest();
			request.setTradeAccountId(tradeAccountId);
			// backend 使用 userId 作为账户标识
			request.setUserId(String.valueOf(tradeAccountId));
			// 钱包名称格式: wallet_{tradeAccountId}
			request.setWalletName("wallet_" + tradeAccountId);
			request.setToken(currency != null ? currency : "USDC");
			
			// 调用 backend API 创建钱包
			PrivyWalletCreateResponse response = cfWorkersApiService.createWallet(request);
			
			if (response != null && response.getSuccess() && response.getAddress() != null) {
				log.info("创建钱包成功: tradeAccountId={}, address={}", tradeAccountId, response.getAddress());
				// 将新钱包地址加入缓存，便于充值轮询
				privyTransactionService.addWalletToCache(response.getAddress());
				return R.data(CreateWalletResultVO.success(response.getAddress()));
			} else {
				String error = response != null ? response.getError() : "Unknown error";
				log.error("创建钱包失败: tradeAccountId={}, error={}", tradeAccountId, error);
				return R.data(CreateWalletResultVO.fail(error));
			}
		} catch (Exception e) {
			log.error("创建钱包异常: ", e);
			return R.data(CreateWalletResultVO.fail("创建钱包异常: " + e.getMessage()));
		}
	}
}
