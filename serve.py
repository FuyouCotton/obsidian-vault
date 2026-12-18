# ローカル確認用のサーバー（キャッシュさせないので、ファイルを直したら再読み込みだけで反映される）
# 使い方:
#   python serve.py          → この PC だけ:  http://localhost:8080/?demo
#   python serve.py --lan    → 同じ Wi-Fi の iPhone からも開ける（表示されるアドレスを Safari で開く）
import http.server
import socket
import sys

args = [a for a in sys.argv[1:] if not a.startswith('--')]
PORT = int(args[0]) if args else 8080
LAN = '--lan' in sys.argv


class NoCache(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      '.js': 'text/javascript', '.webmanifest': 'application/manifest+json'}

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(('10.255.255.255', 1))  # 実際には送信しない。経路から自分の IP を知るだけ
        return s.getsockname()[0]
    except OSError:
        return '127.0.0.1'
    finally:
        s.close()


host = '0.0.0.0' if LAN else '127.0.0.1'
print(f'PC:     http://localhost:{PORT}/?demo')
if LAN:
    print(f'iPhone: http://{lan_ip()}:{PORT}/?demo   （同じ Wi-Fi に接続しておく）')
print('止めるときは Ctrl+C')
http.server.ThreadingHTTPServer((host, PORT), NoCache).serve_forever()
