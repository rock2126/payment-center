#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Mullet E2E 测试脚本

协议规范:
- 创建钱包: Feign 接口 POST /feign/client/sync-solana/createWallet
- 交易记录: MQ fundsChangeExchange -> queue.funds.change.record
- 状态回执: MQ fundsStatusExchange -> queue.funds.status.receipt
"""

import pika
import json
import time
import sys
import requests
import threading

# RabbitMQ 连接配置
RABBITMQ_HOST = '172.31.31.132'
RABBITMQ_PORT = 5672
RABBITMQ_USER = 'trade'
RABBITMQ_PASS = '1qazse4'

# HTTP API 配置
API_BASE_URL = 'http://localhost:8090'

# BladeX 认证配置
# 获取 token: curl -X POST 'http://localhost:8080/blade-auth/oauth/token' \
#   -H 'Authorization: Basic c2FiZXI6c2FiZXJfc2VjcmV0' \
#   -d 'grant_type=password&username=admin&password=admin&tenant_id=000000'
BLADE_AUTH_TOKEN = ''  # 设置你的 access_token

# Exchange 和 Queue
FUNDS_CHANGE_EXCHANGE = 'fundsChangeExchange'
FUNDS_CHANGE_ROUTING_KEY = 'funds.change.record'
FUNDS_STATUS_QUEUE = 'queue.funds.status.receipt'
FUNDS_DEPOSIT_QUEUE = 'queue.funds.deposit.callback'  # 充值回调队列

# 测试地址
TEST_WALLET_ADDRESS = "GcDC4rU2qfwj3KQd4trqfohNDEGJTznqYc3WknXCDfW4"  # 交易账号钱包
LD_POOL_ADDRESS = "5dti98oKZLLh5wc7huYbvFqkB44tLKxPBauj8VqxUiyS"      # LD池/协议金库地址


def get_connection():
    """获取 RabbitMQ 连接"""
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    return pika.BlockingConnection(
        pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    )


def send_message(message: dict):
    """发送消息到 fundsChangeExchange"""
    connection = get_connection()
    channel = connection.channel()
    
    # 转成 JSON 字符串
    body = json.dumps(message)
    
    channel.basic_publish(
        exchange=FUNDS_CHANGE_EXCHANGE,
        routing_key=FUNDS_CHANGE_ROUTING_KEY,
        body=body,
        properties=pika.BasicProperties(
            delivery_mode=2,
            content_type='text/plain',  # 使用 text/plain 让 Spring 识别为 String
            content_encoding='UTF-8'
        )
    )
    print(f"✅ 消息已发送到 {FUNDS_CHANGE_EXCHANGE}")
    print(json.dumps(message, indent=2, ensure_ascii=False))
    connection.close()


def listen_receipt(timeout=30):
    """监听回执队列"""
    connection = get_connection()
    channel = connection.channel()
    
    print(f"\n🎧 监听回执队列: {FUNDS_STATUS_QUEUE} (超时: {timeout}秒)")
    
    received = []
    
    def callback(ch, method, properties, body):
        message = json.loads(body)
        print(f"\n{'='*50}")
        print(f"📨 收到回执:")
        print(json.dumps(message, indent=2, ensure_ascii=False))
        print(f"{'='*50}")
        received.append(message)
        ch.basic_ack(delivery_tag=method.delivery_tag)
    
    channel.basic_consume(queue=FUNDS_STATUS_QUEUE, on_message_callback=callback)
    
    # 非阻塞消费，设置超时
    start = time.time()
    while time.time() - start < timeout:
        connection.process_data_events(time_limit=1)
        if received:
            break
    
    connection.close()
    return received


def send_and_listen(message, timeout=30):
    """先启动监听，再发送消息，确保不错过回执"""
    received = []
    listener_ready = threading.Event()
    
    def listener():
        connection = get_connection()
        channel = connection.channel()
        
        def callback(ch, method, properties, body):
            msg = json.loads(body)
            print(f"\n{'='*50}")
            print(f"📨 收到回执:")
            print(json.dumps(msg, indent=2, ensure_ascii=False))
            print(f"{'='*50}")
            received.append(msg)
            ch.basic_ack(delivery_tag=method.delivery_tag)
        
        channel.basic_consume(queue=FUNDS_STATUS_QUEUE, on_message_callback=callback)
        listener_ready.set()  # 通知主线程监听已就绪
        
        start = time.time()
        while time.time() - start < timeout:
            connection.process_data_events(time_limit=1)
            if received:
                break
        connection.close()
    
    # 启动监听线程
    thread = threading.Thread(target=listener)
    thread.start()
    
    # 等待监听就绪
    listener_ready.wait(timeout=5)
    time.sleep(0.5)  # 额外等待确保监听完全就绪
    
    # 发送消息
    send_message(message)
    print(f"\n🎧 监听回执队列: {FUNDS_STATUS_QUEUE} (超时: {timeout}秒)")
    
    # 等待监听线程结束
    thread.join(timeout=timeout + 5)
    
    return received


def test_create_wallet():
    """TC-001: 创建钱包 (Feign 接口)"""
    print("\n" + "="*60)
    print("📋 TC-001: 创建钱包 (Feign 接口)")
    print("="*60)
    
    url = f"{API_BASE_URL}/feign/client/sync-solana/createWallet"
    headers = {
        "Content-Type": "application/json",
        "Blade-Requested-With": "XMLHttpRequest",
        "Blade-Auth": "bearer test"  # BladeX 内部服务认证头
    }
    
    # 添加认证 token（如果配置了）
    if BLADE_AUTH_TOKEN:
        headers["Blade-Auth"] = f"bearer {BLADE_AUTH_TOKEN}"
    
    payload = {
        "tradeAccountId": 171274799
    }
    
    print(f"🔗 POST {url}")
    print(f"📤 请求: {json.dumps(payload, indent=2)}")
    if BLADE_AUTH_TOKEN:
        print(f"🔑 已添加认证 Token")
    else:
        print(f"⚠️ 未设置认证 Token (BLADE_AUTH_TOKEN)")
    
    try:
        response = requests.post(url, json=payload, headers=headers, timeout=30)
        result = response.json()
        
        print(f"\n📥 响应 (HTTP {response.status_code}):")
        print(json.dumps(result, indent=2, ensure_ascii=False))
        
        # 检查结果
        if result.get('code') == 200 and result.get('data', {}).get('success'):
            address = result['data'].get('address')
            print(f"\n✅ TC-001 通过: 钱包地址 = {address}")
            return True, address
        else:
            error_msg = result.get('data', {}).get('errorMsg') or result.get('msg')
            print(f"\n⚠️ TC-001: {error_msg}")
            return False, None
            
    except requests.exceptions.ConnectionError:
        print(f"\n❌ TC-001 失败: 无法连接到 {API_BASE_URL}")
        print("   请确保 mpx-trade 服务已启动")
        return False, None
    except Exception as e:
        print(f"\n❌ TC-001 异常: {e}")
        return False, None


def test_withdraw():
    """TC-002: 提现 (MQ)"""
    print("\n" + "="*60)
    print("📋 TC-002: 提现 (MQ)")
    print("="*60)
    
    sync_id = int(time.time() * 1000)
    message = {
        "syncSolanaId": sync_id,
        "syncSolanaType": "WITHDRAW",
        "accountAddress": TEST_WALLET_ADDRESS,
        "withdrawAddress": LD_POOL_ADDRESS,
        "amount": 1  # 最小单位: 1 = 0.000001 USDC, 1000000 = 1 USDC
    }
    
    print("\n⏳ 启动监听并发送消息...")
    receipts = send_and_listen(message, timeout=60)
    
    if receipts:
        # 检查返回格式
        receipt = receipts[0]
        if receipt.get('syncSolanaId') == sync_id:
            print(f"✅ TC-002 通过: syncSolanaId 匹配")
        return True
    else:
        print("⚠️ TC-002: 未收到回执")
        return False


def test_consume():
    """TC-003: 消费 (MQ) - amount < 0 表示交易账号→LD池"""
    print("\n" + "="*60)
    print("📋 TC-003: 消费 (MQ)")
    print("="*60)
    
    sync_id = int(time.time() * 1000)
    message = {
        "syncSolanaId": sync_id,
        "syncSolanaType": "TRADE_RECORD",
        "accountAddress": TEST_WALLET_ADDRESS,      # 从哪个账号扣款
        "withdrawAddress": LD_POOL_ADDRESS,         # 转到LD池
        "amount": -1  # 负数表示消费（交易账号钱包→LD池），最小单位: 1 = 0.000001 USDC
    }
    
    print("\n⏳ 启动监听并发送消息...")
    receipts = send_and_listen(message, timeout=60)
    
    if receipts:
        receipt = receipts[0]
        if receipt.get('syncSolanaId') == sync_id:
            print(f"✅ TC-003 通过: syncSolanaId 匹配")
        return True
    else:
        print("⚠️ TC-003: 未收到回执")
        return False


def test_refund():
    """TC-004: 退款 (MQ) - amount > 0 表示LD池→交易账号"""
    print("\n" + "="*60)
    print("📋 TC-004: 退款 (MQ)")
    print("="*60)
    
    sync_id = int(time.time() * 1000)
    message = {
        "syncSolanaId": sync_id,
        "syncSolanaType": "TRADE_RECORD",
        "accountAddress": TEST_WALLET_ADDRESS,      # 目标账号（收款）
        "withdrawAddress": LD_POOL_ADDRESS,         # 从LD池转出
        "amount": 1  # 正数表示退款（LD池→交易账号钱包），最小单位: 1 = 0.000001 USDC
    }
    
    print("\n⏳ 启动监听并发送消息...")
    receipts = send_and_listen(message, timeout=60)
    
    if receipts:
        receipt = receipts[0]
        if receipt.get('syncSolanaId') == sync_id:
            print(f"✅ TC-004 通过: syncSolanaId 匹配")
        return True
    else:
        print("⚠️ TC-004: 未收到回执")
        return False


def test_margin():
    """TC-005: 追加/减少保证金 (MQ)"""
    print("\n" + "="*60)
    print("📋 TC-005: 追加保证金 (MQ)")
    print("="*60)
    
    sync_id = int(time.time() * 1000)
    message = {
        "syncSolanaId": sync_id,
        "syncSolanaType": "ADD_SUB_MARGIN",
        "accountAddress": TEST_WALLET_ADDRESS,      # 从交易账号扣款
        "withdrawAddress": LD_POOL_ADDRESS,         # 转到LD池
        "amount": -1  # 负数表示追加保证金（交易账号→LD池），最小单位: 1 = 0.000001 USDC
    }
    
    print("\n⏳ 启动监听并发送消息...")
    receipts = send_and_listen(message, timeout=60)
    
    if receipts:
        receipt = receipts[0]
        if receipt.get('syncSolanaId') == sync_id:
            print(f"✅ TC-005 通过: syncSolanaId 匹配")
        return True
    else:
        print("⚠️ TC-005: 未收到回执")
        return False


def check_mq_setup():
    """检查 MQ Exchange/Queue 是否存在"""
    print("\n" + "="*60)
    print("🔍 检查 MQ 配置")
    print("="*60)
    
    try:
        connection = get_connection()
        channel = connection.channel()
        
        # 检查 Exchange
        channel.exchange_declare(exchange=FUNDS_CHANGE_EXCHANGE, exchange_type='topic', passive=True)
        print(f"✅ Exchange {FUNDS_CHANGE_EXCHANGE} 存在")
        
        # 检查 Queue
        result = channel.queue_declare(queue=FUNDS_STATUS_QUEUE, passive=True)
        print(f"✅ Queue {FUNDS_STATUS_QUEUE} 存在 (消息数: {result.method.message_count})")
        
        connection.close()
        return True
    except Exception as e:
        print(f"❌ MQ 配置检查失败: {e}")
        return False


def run_all_tests():
    """运行所有测试"""
    print("\n" + "="*60)
    print("🚀 Mullet E2E 测试开始")
    print("="*60)
    
    # 检查 MQ 配置
    if not check_mq_setup():
        print("\n❌ MQ 配置检查失败，终止测试")
        return
    
    results = {}
    
    # TC-001: 创建钱包 (Feign)
    passed, address = test_create_wallet()
    results['TC-001 创建钱包'] = passed
    time.sleep(2)
    
    # TC-002: 提现
    results['TC-002 提现'] = test_withdraw()
    time.sleep(2)
    
    # TC-003: 消费
    results['TC-003 消费'] = test_consume()
    time.sleep(2)
    
    # TC-004: 退款
    results['TC-004 退款'] = test_refund()
    time.sleep(2)
    
    # TC-005: 追加保证金
    results['TC-005 保证金'] = test_margin()
    
    # 汇总
    print("\n" + "="*60)
    print("📊 测试结果汇总")
    print("="*60)
    for tc, passed in results.items():
        status = "✅ 通过" if passed else "⚠️ 待验证"
        print(f"  {tc}: {status}")
    
    passed_count = sum(1 for v in results.values() if v)
    print(f"\n通过率: {passed_count}/{len(results)}")


def listen_deposit_callback():
    """监听充值回调（充值是被动接收的，通过轮询 backend）"""
    print("\n" + "="*60)
    print("📋 监听充值回调")
    print("="*60)
    print(f"充值地址: {TEST_WALLET_ADDRESS}")
    print(f"充值回调队列: {FUNDS_DEPOSIT_QUEUE}")
    print("充值流程: 用户转入USDC → Cobo webhook → mpx-trade轮询 → 发送回调")
    print("轮询间隔: 30秒")
    print("\n⏳ 监听充值回调队列，等待充值回调（Ctrl+C 退出）...")
    
    connection = get_connection()
    channel = connection.channel()
    
    # 声明队列（确保存在）
    channel.queue_declare(queue=FUNDS_DEPOSIT_QUEUE, durable=True)
    
    def callback(ch, method, properties, body):
        message = json.loads(body)
        print(f"\n{'='*50}")
        print(f"📨 收到充值回调:")
        print(json.dumps(message, indent=2, ensure_ascii=False))
        
        # 检查是否是充值回调
        if 'address' in message:
            print(f"\n✅ 充值成功: 地址={message.get('address')}, 金额={message.get('amount')}")
        print(f"{'='*50}")
        ch.basic_ack(delivery_tag=method.delivery_tag)
    
    try:
        channel.basic_consume(queue=FUNDS_DEPOSIT_QUEUE, on_message_callback=callback)
        channel.start_consuming()
    except KeyboardInterrupt:
        print("\n已停止监听")
        connection.close()


if __name__ == '__main__':
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        if cmd == 'wallet':
            test_create_wallet()
        elif cmd == 'withdraw':
            test_withdraw()
        elif cmd == 'consume':
            test_consume()
        elif cmd == 'refund':
            test_refund()
        elif cmd == 'margin':
            test_margin()
        elif cmd == 'deposit':
            listen_deposit_callback()
        elif cmd == 'check':
            check_mq_setup()
        elif cmd == 'all':
            run_all_tests()
        else:
            print(f"未知命令: {cmd}")
            print("可用命令: wallet, withdraw, consume, refund, margin, deposit, check, all")
    else:
        run_all_tests()
