package org.trade.solana.listener;

import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.rpc.Cluster;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.AccountInfo;
import org.p2p.solanaj.rpc.types.ProgramAccount;
import org.p2p.solanaj.rpc.types.SignatureInformation;
import org.p2p.solanaj.rpc.types.config.Commitment;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.RedeemApplyEntity;
import org.trade.solana.enums.LpRedeemAuditStatus;
import org.trade.solana.enums.LpRedeemExecuteStatus;
import org.trade.solana.service.IRedeemApplyService;
import org.trade.solana.utils.SolanajConnectUtil;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.List;

/**
 * 赎回申请监听
 */
@Slf4j
@Component
public class RedeemApplyListener {

	private static final PublicKey lpAddress = new PublicKey("9DpsVGhz6kbfbJTjt44nzEAvkmoTeo8ZW9XkSuhc3LLD");
	// Mainnet USDC mint address
	private static final PublicKey usdcMintAddress = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
	private static final PublicKey programId = new PublicKey("8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN");

	@Autowired
	private IRedeemApplyService redeemApplyService;

	/**
	 * MXLP定时监听赎回申请
	 */
	@Scheduled(cron = "0/20 * * * * ?")	// 从0秒开始，每隔30秒运行一次
	public void redeemApply(){
		try {
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();

			// 获取LP池USDC金额
			PublicKey lpUsdcAddress = rpcClient.getApi().getTokenAccountsByOwner(lpAddress, usdcMintAddress);
			String lpBalance = rpcClient.getApi().getTokenAccountBalance(lpUsdcAddress).getUiAmountString();
//			log.info("lpAmount Balance: {}", lpBalance);

			// 获取赎回流动性池USDC金额
			PublicKey.ProgramDerivedAddress usdcPoolPda = PublicKey.findProgramAddress(List.of("usdc-pool".getBytes()), programId);
			String usdcPoolBalance = rpcClient.getApi().getTokenAccountBalance(usdcPoolPda.getAddress()).getUiAmountString();
//			log.info("usdcPoolAmount Balance: {}", usdcPoolBalance);

			// 获取MXLP总量
			PublicKey.ProgramDerivedAddress mxlpManagePda = PublicKey.findProgramAddress(List.of("mxlp-manage".getBytes()), programId);
			AccountInfo accountInfo = rpcClient.getApi().getAccountInfo(mxlpManagePda.getAddress());
			ByteBuffer buffer = ByteBuffer.wrap(accountInfo.getDecodedData());
			buffer.order(ByteOrder.LITTLE_ENDIAN);
			byte[] txData = new byte[8];
			ByteBuffer headByte = buffer.get(txData);
			BigDecimal totalMinted = new BigDecimal(buffer.getLong()).divide(new BigDecimal(10).pow(6), 6, RoundingMode.DOWN);
			BigDecimal totalBurned = new BigDecimal(buffer.getLong()).divide(new BigDecimal(10).pow(6), 6, RoundingMode.DOWN);
//			log.info("totalMinted：{}, totalBurned：{}", totalMinted, totalBurned);
			BigDecimal mxlpTotal = totalMinted.subtract(totalBurned);

			// （LP池USDC金额 + 赎回流动性池USDC金额）/ MXLP总量
			BigDecimal mxlpPrice = new BigDecimal(lpBalance).add(new BigDecimal(usdcPoolBalance)).divide(mxlpTotal, 6, RoundingMode.DOWN);

			// 赎回程序账户
			List<ProgramAccount> programAccounts = rpcClient.getApi().getProgramAccounts(programId);
			for (ProgramAccount programAccount : programAccounts) {
				// 查询是否重复提交 TODO 注意区块链分叉的情况 Signature 不一样
				QueryWrapper<RedeemApplyEntity> queryWrapper = new QueryWrapper<>();
				queryWrapper.eq("address", programAccount.getPublicKey().toBase58());
				queryWrapper.notIn("execute_status", LpRedeemExecuteStatus.WAIT_CONFIRM, LpRedeemExecuteStatus.EXECUTE_SUCCESS, LpRedeemExecuteStatus.EXECUTE_FAIL);
				long count = redeemApplyService.count(queryWrapper);
				if (count > 0) break;

				AccountInfo accountPda = rpcClient.getApi().getAccountInfo(programAccount.getPublicKey());
				if (accountPda.getDecodedData().length == 48) {
					ByteBuffer bufferPda = ByteBuffer.wrap(accountPda.getDecodedData());
					bufferPda.order(ByteOrder.LITTLE_ENDIAN);
					// 解析PDA头信息
					byte[] txHead = new byte[8];
					bufferPda.get(txHead);
					// 解析PDA redeem_address 数据
					byte[] txRedeemAddress = new byte[32];
					bufferPda.get(txRedeemAddress);
					// 解析PDA mxlp_amount 数据
					byte[] txMxlpAmount = new byte[8];
					bufferPda.get(txMxlpAmount);

					// 获取赎回申请信息
					String redeemAddress = new PublicKey(txRedeemAddress).toBase58() ;
					Long redeemAmountVal = ByteBuffer.wrap(txMxlpAmount).order(ByteOrder.LITTLE_ENDIAN).getLong();
					// 计算赎回MXLP数量
					BigDecimal redeemAmount = new BigDecimal(redeemAmountVal).divide(new BigDecimal(10).pow(6), 6, RoundingMode.DOWN);

					// 获取申请Signature
					List<SignatureInformation> signatureInformationList = rpcClient.getApi().getSignaturesForAddress(programAccount.getPublicKey(), 1, Commitment.CONFIRMED);
					String redeemSignature = signatureInformationList != null && !signatureInformationList.isEmpty() ? signatureInformationList.get(0).getSignature() : null;
					if (redeemSignature != null) redeemApplyService.saveRedeemApply(redeemAddress, redeemAmount, redeemSignature, mxlpPrice);
//					log.info("redeem_address: {}, mxlp_amount: {}", redeemAddress, redeemAmountVal);
				}
			}
		} catch (RpcException e) {
			throw new RuntimeException(e);
		}
	}

}
