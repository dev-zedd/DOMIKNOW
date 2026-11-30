const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server/config/mailer.js'), 'utf8');
const recipient = 'resident@example.invalid';
const sender = 'sender@example.invalid';

function fixture(env, responseStatus = 201) {
    const requests = [];
    const smtp = [];
    const logs = [];
    const dependencies = {
        dotenv: { config() {} },
        nodemailer: { createTransport: () => ({ sendMail: async message => smtp.push(message) }) }
    };
    const context = {
        module: { exports: {} },
        require: name => dependencies[name],
        process: { env },
        console: { error: (...args) => logs.push(args) },
        AbortSignal,
        fetch: async (url, options) => {
            requests.push({ url, options, body: JSON.parse(options.body) });
            return { ok: responseStatus === 201, status: responseStatus };
        }
    };
    vm.runInNewContext(source, context);
    return { mailer: context.module.exports, requests, smtp, logs };
}

test('verification and password reset codes use Brevo over HTTPS when configured', async () => {
    const { mailer, requests, smtp } = fixture({
        BREVO_API_KEY: 'test-api-key',
        BREVO_FROM_EMAIL: sender,
        SMTP_HOST: 'smtp.example.invalid',
        SMTP_USER: sender,
        SMTP_PASS: 'test-smtp-password'
    });

    assert.equal(await mailer.sendVerificationEmail(recipient, '123456'), true);
    assert.equal(await mailer.sendForgotPasswordEmail(recipient, '654321'), true);
    assert.equal(smtp.length, 0);
    assert.equal(requests.length, 2);
    for (const request of requests) {
        assert.equal(request.url, 'https://api.brevo.com/v3/smtp/email');
        assert.equal(request.options.method, 'POST');
        assert.equal(request.options.headers['api-key'], 'test-api-key');
        assert.equal(request.body.sender.email, sender);
        assert.deepEqual(request.body.to, [{ email: recipient }]);
    }
    assert.match(requests[0].body.subject, /verification/i);
    assert.match(requests[0].body.htmlContent, /123456/);
    assert.match(requests[1].body.subject, /password reset/i);
    assert.match(requests[1].body.htmlContent, /654321/);
});

test('provider rejections return failure without logging the recipient, credentials, or code', async () => {
    const { mailer, logs } = fixture({ BREVO_API_KEY: 'test-api-key', BREVO_FROM_EMAIL: sender }, 401);
    assert.equal(await mailer.sendForgotPasswordEmail(recipient, '654321'), false);
    assert.match(JSON.stringify(logs), /401/);
    assert.doesNotMatch(JSON.stringify(logs), /resident@example\.invalid|test-api-key|654321/);
});

test('SMTP remains available with SMTP settings and partial Brevo settings fail closed', async () => {
    const smtpEnv = { SMTP_HOST: 'smtp.example.invalid', SMTP_USER: sender, SMTP_PASS: 'test-smtp-password' };
    const fallback = fixture(smtpEnv);
    assert.equal(await fallback.mailer.sendVerificationEmail(recipient, '123456'), true);
    assert.equal(fallback.smtp.length, 1);
    assert.equal(fallback.requests.length, 0);

    const incomplete = fixture({ ...smtpEnv, BREVO_FROM_EMAIL: sender });
    assert.equal(incomplete.mailer.isEmailDeliveryConfigured(), false);
    assert.equal(await incomplete.mailer.sendVerificationEmail(recipient, '123456'), false);
    assert.equal(incomplete.smtp.length, 0);
    assert.equal(incomplete.requests.length, 0);
});
