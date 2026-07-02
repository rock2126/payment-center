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
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.vo.privy.PrivyWalletCreateRequest;
import org.trade.solana.vo.privy.PrivyWalletCreateResponse;
import org.trade.solana.vo.privy.PrivyWithdrawRequest;
import org.trade.solana.vo.privy.PrivyWithdrawResponse;
import org.trade.solana.vo.privy.PrivyTransferRequest;
import org.trade.solana.vo.privy.PrivyTransferResponse;
import org.trade.solana.vo.funds.CreateWalletResultVO;
import org.trade.solana.vo.funds.CreateWalletVO;
import org.trade.solana.vo.funds.FundsChangeResultVO;
import org.trade.solana.vo.funds.FundsTransferVO;
import org.trade.solana.vo.funds.WithdrawVO;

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
	@Autowired
	private CfWorkersApiConfig cfWorkersApiConfig;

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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
	public R<CreateWalletResultVO> createWallet(@RequestHeader(value = "Blade-Requested-With", required = false) String bladeRequestedWith,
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
				// 双钱包拆分：收款 Solana = getAddress()；另含 ETH/TRON 收款地址 + MUSD 交易钱包地址
				log.info("创建钱包成功: tradeAccountId={}, sol(收款)={}, eth={}, tron={}, musd={}",
						tradeAccountId, response.getReceivingSolAddress(), response.getEthereumAddress(),
						response.getTronAddress(), response.getMusdAddress());
				// 只把收款 Solana 地址加入充值轮询缓存（MUSD 钱包不收款，不入缓存）
				privyTransactionService.addWalletToCache(response.getReceivingSolAddress());

				CreateWalletResultVO result = CreateWalletResultVO.success(response.getReceivingSolAddress());
				result.setSolanaReceivingAddress(response.getReceivingSolAddress());
				result.setEthereumAddress(response.getEthereumAddress());
				result.setTronAddress(response.getTronAddress());
				result.setMusdAddress(response.getMusdAddress());
				result.setSolanaWalletId(response.getWalletId());
				result.setMusdWalletId(response.getMusdWalletId());
				if (response.getData() != null && response.getData().getReceiving() != null) {
					result.setEvmWalletId(response.getData().getReceiving().getEvmWalletId());
					result.setTronWalletId(response.getData().getReceiving().getTronWalletId());
				}
				return R.data(result);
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

	/**
	 * 提现（changeType=2）
	 * 将用户 Privy 钱包资金转出到外部地址，同时写入上链记录
	 */
	@Override
	@PreAuth("permitAll()")
	@PostMapping(API_PREFIX + "/withdraw")
	public R<FundsChangeResultVO> withdraw(@RequestHeader("Blade-Requested-With") String bladeRequestedWith,
			@RequestBody WithdrawVO withdrawVO) {
		try {
			log.info("Feign提现: solanaSyncId={}, tradeAccountId={}, amount={}",
					withdrawVO.getSolanaSyncId(), withdrawVO.getTradeAccountId(), withdrawVO.getAmount());

			// 幂等检查（与 TradeSolanaSyncCron.executeTransferWithMemo 相同的模式）：
			// 已提交/成功则直接返回既有结果；否则复用同一条记录而不是重复插入。
			// 防止 Feign 调用被重试（网络超时重发等）导致重复出金。
			PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(withdrawVO.getSolanaSyncId());
			if (existing != null
					&& (PrivyTransactionStatus.SUBMITTED.equals(existing.getStatus())
						|| PrivyTransactionStatus.SUCCESS.equals(existing.getStatus()))) {
				log.warn("提现已提交，跳过重复调用: solanaSyncId={}, privyTxId={}",
						withdrawVO.getSolanaSyncId(), existing.getPrivyTransactionId());
				return R.data(FundsChangeResultVO.success(existing.getPrivyTransactionId()));
			}
			PrivyTransactionEntity entity = existing != null ? existing
					: privyTransactionService.createWithdrawTransaction(
						withdrawVO.getSolanaSyncId(), withdrawVO.getTradeAccountId(),
						withdrawVO.getWalletAddress(), withdrawVO.getToAddress(),
						withdrawVO.getAmount(), withdrawVO.getBusinessId(), withdrawVO.getRemark());

			// 调用 backend API 执行提现
			PrivyWithdrawRequest request = new PrivyWithdrawRequest();
			request.setTradeAccountId(withdrawVO.getTradeAccountId());
			request.setFromAddress(withdrawVO.getWalletAddress());
			request.setToAddress(withdrawVO.getToAddress());
			request.setAmount(withdrawVO.getAmount());
			request.setRequestId(entity.getRequestId());
			request.setMemo(withdrawVO.getRemark());
			request.setCoinKey(withdrawVO.getCoinKey());
			request.setChainNetwork(withdrawVO.getChainNetwork());
			request.setContractAddress(withdrawVO.getContractAddress());
			request.setServiceFee(withdrawVO.getServiceFee());
			if (withdrawVO.getCoinKey() != null && !withdrawVO.getCoinKey().isEmpty()) {
				request.setToken(withdrawVO.getCoinKey());
			}

			PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);

			if (response != null && response.getSuccess()) {
				String privyTxId = response.getPrivyTransactionId();
				entity.setPrivyTransactionId(privyTxId);
				entity.setStatus(PrivyTransactionStatus.SUBMITTED);
				privyTransactionService.updateById(entity);
				log.info("提现提交成功: solanaSyncId={}, privyTxId={}",
						withdrawVO.getSolanaSyncId(), privyTxId);
				return R.data(FundsChangeResultVO.success(privyTxId));
			} else {
				String errorMsg = response != null ? response.getError() : "Unknown error";
				entity.setStatus(PrivyTransactionStatus.RETRY);
				entity.setFailReason(errorMsg);
				privyTransactionService.updateById(entity);
				log.error("提现提交失败: solanaSyncId={}, error={}",
						withdrawVO.getSolanaSyncId(), errorMsg);
				return R.data(FundsChangeResultVO.fail(errorMsg));
			}
		} catch (Exception e) {
			log.error("提现异常: solanaSyncId={}", withdrawVO.getSolanaSyncId(), e);
			return R.data(FundsChangeResultVO.fail("提现异常: " + e.getMessage()));
		}
	}

	/**
	 * 消费/退款（changeType=3/4）
	 * changeType=3 消费：用户钱包 → 协议金库
	 * changeType=4 退款：协议金库 → 用户钱包
	 */
	@Override
	@PreAuth("permitAll()")
	@PostMapping(API_PREFIX + "/transfer")
	public R<FundsChangeResultVO> transfer(@RequestHeader("Blade-Requested-With") String bladeRequestedWith,
			@RequestBody FundsTransferVO transferVO) {
		try {
			Integer changeType = transferVO.getChangeType();
			log.info("Feign转账: solanaSyncId={}, tradeAccountId={}, changeType={}, amount={}",
					transferVO.getSolanaSyncId(), transferVO.getTradeAccountId(), changeType, transferVO.getAmount());

			String fromAddress;
			String toAddress;

			// 成交结算金库 = MUSD LD 结算钱包
			String settlementVault = cfWorkersApiConfig.getMusdLdAddress();
			if (changeType == 3) {
				// 消费：用户钱包 → MUSD LD 结算钱包
				fromAddress = transferVO.getWalletAddress();
				toAddress = settlementVault;
				if (toAddress == null || toAddress.isEmpty()) {
					return R.data(FundsChangeResultVO.fail("消费转账失败：MUSD LD 结算地址(及回退协议金库)未配置"));
				}
			} else if (changeType == 4) {
				// 退款：MUSD LD 结算钱包 → 用户钱包
				fromAddress = settlementVault;
				toAddress = transferVO.getWalletAddress();
				if (fromAddress == null || fromAddress.isEmpty()) {
					return R.data(FundsChangeResultVO.fail("退款转账失败：MUSD LD 结算地址(及回退协议金库)未配置"));
				}
			} else {
				return R.data(FundsChangeResultVO.fail("不支持的 changeType: " + changeType));
			}

			// 幂等检查（与 TradeSolanaSyncCron.executeTransferWithMemo 相同的模式）：
			// 已提交/成功则直接返回既有结果；否则复用同一条记录而不是重复插入。
			PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(transferVO.getSolanaSyncId());
			if (existing != null
					&& (PrivyTransactionStatus.SUBMITTED.equals(existing.getStatus())
						|| PrivyTransactionStatus.SUCCESS.equals(existing.getStatus()))) {
				log.warn("转账已提交，跳过重复调用: solanaSyncId={}, changeType={}, privyTxId={}",
						transferVO.getSolanaSyncId(), changeType, existing.getPrivyTransactionId());
				return R.data(FundsChangeResultVO.success(existing.getPrivyTransactionId()));
			}
			PrivyTransactionEntity entity = existing != null ? existing
					: privyTransactionService.createTransferTransaction(
						transferVO.getSolanaSyncId(), transferVO.getTradeAccountId(),
						fromAddress, toAddress,
						transferVO.getAmount(), changeType,
						transferVO.getBusinessId(), transferVO.getRemark());

			// 调用 backend API 执行转账
			PrivyTransferRequest request = new PrivyTransferRequest();
			request.setTradeAccountId(transferVO.getTradeAccountId());
			request.setFromAddress(fromAddress);
			request.setToAddress(toAddress);
			request.setAmount(transferVO.getAmount());
			request.setChangeType(changeType);
			request.setRequestId(entity.getRequestId());
			request.setMemo(transferVO.getRemark());

			PrivyTransferResponse response = cfWorkersApiService.transfer(request);

			if (response != null && response.getSuccess()) {
				String privyTxId = response.getPrivyTransactionId();
				entity.setPrivyTransactionId(privyTxId);
				entity.setStatus(PrivyTransactionStatus.SUBMITTED);
				privyTransactionService.updateById(entity);
				log.info("转账提交成功: solanaSyncId={}, changeType={}, privyTxId={}",
						transferVO.getSolanaSyncId(), changeType, privyTxId);
				return R.data(FundsChangeResultVO.success(privyTxId));
			} else {
				String errorMsg = response != null ? response.getError() : "Unknown error";
				entity.setStatus(PrivyTransactionStatus.RETRY);
				entity.setFailReason(errorMsg);
				privyTransactionService.updateById(entity);
				log.error("转账提交失败: solanaSyncId={}, changeType={}, error={}",
						transferVO.getSolanaSyncId(), changeType, errorMsg);
				return R.data(FundsChangeResultVO.fail(errorMsg));
			}
		} catch (Exception e) {
			log.error("转账异常: solanaSyncId={}", transferVO.getSolanaSyncId(), e);
			return R.data(FundsChangeResultVO.fail("转账异常: " + e.getMessage()));
		}
	}
}
