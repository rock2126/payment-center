package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSONObject;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.core.AccountMeta;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.programs.SystemProgram;
import org.p2p.solanaj.programs.TokenProgram;
import org.p2p.solanaj.rpc.Cluster;
import org.p2p.solanaj.rpc.RpcClient;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.service.ISolanajFollowService;
import org.trade.solana.service.ISolanajLpService;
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
public class SolanajLpServiceImpl implements ISolanajLpService {

	/**
	 * LP池赎回链上执行
	 * @param address
	 * @param audit
	 * @return
	 */
	@Override
	public String lpRedeemExecute(String address, Boolean audit) {
		try {
			RpcClient rpcClient = new RpcClient(Cluster.DEVNET);
			Account signer = SolanajUtil.walletPrivateKey();
			PublicKey programId = new PublicKey("8KYGPUeMKA8vPfzfzu3qCZYHAqhbY3n31iHPCdHDPgpN");	// 合约地址
			PublicKey usdcMintAddress = new PublicKey("Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr");	// USDC代币地址
			PublicKey.ProgramDerivedAddress mxlpMintPda = PublicKey.findProgramAddress(List.of("mxlp-mint".getBytes()), programId);	// MXLP代币派生种子（seeds）
			PublicKey.ProgramDerivedAddress mxlpManagePda = PublicKey.findProgramAddress(List.of("mxlp-manage".getBytes()), programId);	// MXLP代币管理派生种子（seeds）
			PublicKey.ProgramDerivedAddress usdcPoolPda = PublicKey.findProgramAddress(List.of("usdc-pool".getBytes()), programId);	// USDC赎回流动性池派生种子（seeds）
			PublicKey.ProgramDerivedAddress mxlpPoolPda = PublicKey.findProgramAddress(List.of("mxlp-pool".getBytes()), programId);	// MXLP赎回流动性池派生种子（seeds）
			PublicKey redeemUsdcAccount = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(address), usdcMintAddress);	// 赎回USDC代币账户
			PublicKey redeemMxlpAccount = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(address), mxlpMintPda.getAddress());	// 赎回MXLP代币账户
			PublicKey.ProgramDerivedAddress redeemRecordPda = PublicKey.findProgramAddress(List.of("redeem-record".getBytes(), new PublicKey(address).toByteArray()), programId);	// MXLP赎回记录派生种子（seeds）
			PublicKey lpVault = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey("9DpsVGhz6kbfbJTjt44nzEAvkmoTeo8ZW9XkSuhc3LLD"), usdcMintAddress);	// LP金库

			// 传递参数
			List<byte[]> params = new ArrayList<>();
			params.add(new PublicKey(address).toByteArray());
			params.add(JavaToRustUtil.toBytes(audit ? 1 : 0));
			// 传递账户
			List<AccountMeta> accounts = Arrays.asList(
				new AccountMeta(usdcMintAddress, false, true), // USDC代币地址
				new AccountMeta(mxlpMintPda.getAddress(), false, true), // USDC代币地址
				new AccountMeta(mxlpManagePda.getAddress(), false, true), //  MXLP 代币管理
				new AccountMeta(usdcPoolPda.getAddress(), false, true), // USDC 赎回流动性池
				new AccountMeta(mxlpPoolPda.getAddress(), false, true), // MXLP 赎回流动性池
				new AccountMeta(redeemUsdcAccount, false, true), // 赎回USDC代币账户
				new AccountMeta(redeemMxlpAccount, false, true), // 赎回MXLP代币账户
				new AccountMeta(redeemRecordPda.getAddress(), false, true), // MXLP赎回记录PDA
				new AccountMeta(lpVault, false, true), // LP金库
				new AccountMeta(signer.getPublicKey(), true, true), // 所有者（需签名）
				new AccountMeta(TokenProgram.PROGRAM_ID, false, false), // 添加缺失的系统程序
				new AccountMeta(SystemProgram.PROGRAM_ID, false, false) // 添加缺失的Token系统程序
			);

			String signature = SolanajUtil.callContract(rpcClient, programId, "redeem_audit", params, accounts, signer);
			log.info("LP池赎回链上执行已发送: {}", signature);

			return signature;
		} catch (Exception e) {
			log.error("LP池赎回链上执行异常：", e);
		}
		return null;
	}

}
