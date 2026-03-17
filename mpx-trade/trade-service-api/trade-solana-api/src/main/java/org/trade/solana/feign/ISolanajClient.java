package org.trade.solana.feign;

import org.springblade.core.tool.api.R;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestParam;
import org.trade.solana.constant.AppNameConstant;
import org.trade.solana.vo.InitLbPoolVO;
import org.trade.solana.vo.InitTradeAddressVO;
import org.trade.solana.vo.LpRedeemExecuteVO;
import org.trade.solana.vo.funds.CreateWalletResultVO;
import org.trade.solana.vo.funds.CreateWalletVO;

import java.math.BigDecimal;

/**
 * SolanaJ Feign接口类
 */
@FeignClient(
	value = AppNameConstant.TRADE_SOLANA
)
public interface ISolanajClient {

	/**
	 * 接口前缀
	 */
	String API_PREFIX = "/feign/client/sync-solana";

	/**
	 * 初始化用户资金账户
	 * @param initTradeAddress
	 * @return
	 */
	@PostMapping(API_PREFIX + "/initTradeAddress")
	R<String> initTradeAddress(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody InitTradeAddressVO initTradeAddress);

	/**
	 * 初始化LB池账户
	 * @param initLbPoolVO
	 * @return
	 */
	@PostMapping(API_PREFIX + "/initLbPool")
	R<String> initLbPool(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody InitLbPoolVO initLbPoolVO);

	/**
	 * LP池赎回链上执行
	 * @param lpRedeemExecuteVO
	 * @return
	 */
	@PostMapping(API_PREFIX + "/lpRedeemExecute")
	R<String> lpRedeemExecute(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody LpRedeemExecuteVO lpRedeemExecuteVO);

	/**
	 * 确认交易
	 * @param signature
	 * @return
	 */
	@PostMapping(API_PREFIX + "/confirmedTransaction")
	R<Boolean> confirmedTransaction(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestParam String signature);

//	/**
//	 * 查询LP池金额
//	 * @return
//	 */
//	@PostMapping(API_PREFIX + "/lpUsdcBalance")
//	R<BigDecimal> lpUsdcBalance();

	/**
	 * 创建钱包
	 * @param bladeRequestedWith 请求头
	 * @param createWalletVO 创建钱包参数
	 * @return 创建结果（包含钱包地址）
	 */
	@PostMapping(API_PREFIX + "/createWallet")
	R<CreateWalletResultVO> createWallet(@RequestHeader("Blade-Requested-With") String bladeRequestedWith, @RequestBody CreateWalletVO createWalletVO);

}
