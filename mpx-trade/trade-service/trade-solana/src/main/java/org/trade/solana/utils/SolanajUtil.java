package org.trade.solana.utils;

import lombok.extern.slf4j.Slf4j;
import org.bitcoinj.core.Base58;
import org.p2p.solanaj.core.*;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.List;

/**
 * SolanaJ 工具类
 */
@Slf4j
public class SolanajUtil {

	/**
	 * 本地主钱包私钥
	 * @return
	 */
	public static Account walletPrivateKey() {
		// 将私钥转换为字符串
		int[] secretKey = {116,117,239,129,165,32,14,28,218,132,231,236,47,150,18,119,18,224,157,55,0,229,250,153,49,46,34,3,205,165,193,224,31,21,198,85,134,31,54,211,242,90,158,68,81,136,196,63,149,200,8,228,32,203,84,64,149,142,0,79,239,84,200,192}; // ASCII码
		byte[] secretKeyBytes = new byte[secretKey.length];
		for (int i = 0; i < secretKey.length; i++) {
			secretKeyBytes[i] = (byte) (secretKey[i] & 0xFF); // 强制转换并截断
		}
		String privateKey = Base58.encode(secretKeyBytes);
//        System.out.println("私钥: " + privateKey + "\n");
		Account walletPrivateKey = new Account(Base58.decode(privateKey));

		return walletPrivateKey;
	}

	/**
	 * 调用智能合约
	 * @param rpcClient
	 * @param programId
	 * @param discriminator
	 * @param params
	 * @param accounts
	 * @param walletPrivateKey
	 * @return
	 */
	public static String callContract(RpcClient rpcClient, PublicKey programId, String discriminator,
									  List<byte[]> params, List<AccountMeta> accounts, Account walletPrivateKey) {
		try {
			// 构建指令数据（SPL Token 转账指令）
			ByteArrayOutputStream data = new ByteArrayOutputStream();
			DataOutputStream dataStream = new DataOutputStream(data);
			dataStream.write(encodeInitializeData(discriminator)); // 指令标识符
			for (byte[] param : params)
				dataStream.write(param);

			// 创建并发送交易
			Transaction tx = new Transaction();
			tx.addInstruction(new TransactionInstruction(programId, accounts, data.toByteArray()));
			tx.setRecentBlockHash(rpcClient.getApi().getLatestBlockhash().toString());

			String signature = rpcClient.getApi().sendTransaction(tx, walletPrivateKey);
			return signature;
		} catch (IOException e) {
			throw new RuntimeException(e);
		} catch (RpcException e) {
			throw new RuntimeException(e);
		}
	}

	/**
	 * 查询 Transaction
	 * @param rpcClient
	 * @param signature
	 */
	public static void transaction(RpcClient rpcClient, String signature) {
		// 查询交易状态
		try {
			ConfirmedTransaction transaction = rpcClient.getApi().getTransaction(signature);
			System.out.println(transaction.getSlot());
			System.out.println("\nErr: " + transaction.getMeta().getErr());
			System.out.println("Fee: " + transaction.getMeta().getFee());
			System.out.println("Status: " + transaction.getMeta().getStatus().getOk());
			System.out.println("Message: " + transaction.getTransaction().getMessage());
			System.out.println("Blocktime: " + transaction.getTransaction().getBlocktime());
		} catch (RpcException e) {
			log.error("查询 Transaction 异常: signature={}", signature, e);
			throw new RuntimeException(e);
		}
	}

	/**
	 * 生成Anchor指令标识符
	 * Encodes the "global::initialize" sighash
	 * @return byte array containing sighash for "global::initialize"
	 */
	public static byte[] encodeInitializeData(String methodName) {
		MessageDigest digest = null;
		byte[] encodedHash = null;
		int sigHashStart = 0;
		int sigHashEnd = 8;
		String prefix = "global:";

		try {
			digest = MessageDigest.getInstance("SHA-256");
			encodedHash = Arrays.copyOfRange(
				digest.digest(
					(prefix + methodName).getBytes(
						StandardCharsets.UTF_8
					)
				),
				sigHashStart,
				sigHashEnd
			);
		} catch (NoSuchAlgorithmException e) {
			log.error("生成 Anchor 指令标识符异常: methodName={}", methodName, e);
		}

		return encodedHash;
	}

}
