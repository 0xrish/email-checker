import http from 'http';

const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  } else if (req.url === '/v0/check_email' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => {
      body += chunk.toString();
    });
    req.on('end', () => {
      const data = JSON.parse(body);
      const email = data.to_email;
      
      const response = {
        "input": email,
        "is_reachable": "unknown",
        "misc": {
          "is_disposable": false,
          "is_role_account": false,
          "is_b2c": true,
          "gravatar_url": null,
          "haveibeenpwned": null
        },
        "mx": {
          "accepts_mail": true,
          "records": [
            "alt4.gmail-smtp-in.l.google.com.",
            "alt3.gmail-smtp-in.l.google.com."
          ]
        },
        "smtp": {
          "error": {
            "type": "Timeout",
            "message": {
              "secs": 15,
              "nanos": 0
            }
          }
        },
        "syntax": {
          "address": email,
          "domain": email.split('@')[1],
          "is_valid_syntax": true,
          "username": email.split('@')[0],
          "normalized_email": email.replace('.', '')
        },
        "debug": {
          "backend_name": "reacher-cli"
        }
      };
      
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
    });
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }
});

server.listen(8081, '127.0.0.1', () => {
  console.log('Mock backend listening on port 8081');
});
