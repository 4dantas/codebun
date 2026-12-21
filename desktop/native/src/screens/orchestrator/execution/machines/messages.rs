use super::{Value, pick};

pub(in crate::screens::orchestrator::execution) fn guidance(status: &str, locale: &str) -> &'static str {
    match status {
        "invalid" => pick(locale, "Confira host, usuário, porta e nome. Informe usuário e porta apenas uma vez.", "Check host, user, port and name. Enter user and port only once."),
        "duplicate" => pick(locale, "Essa máquina já está na lista. Teste a conexão no cartão dela.", "This machine is already listed. Test the connection on its card."),
        "invalidClient" => pick(locale, "Selecione a pasta de conexão com o endereço, os certificados e a chave do CodeBun.", "Choose the connection folder containing the worker address, certificates and key."),
        "inUse" => pick(locale, "Troque o destino de execução antes de arquivar a conexão.", "Switch the execution target before archiving this connection."),
        "archived" => pick(locale, "Conexão arquivada. A máquina remota não foi alterada.", "Connection archived. The remote machine is unchanged."),
        "denied" => pick(locale, "Acesso negado. Confira o usuário, a chave ou a senha e os métodos aceitos pelo servidor.", "Access denied. Check the username, key or password and the methods allowed by the server."),
        "vaultUnavailable" => pick(locale, "Não foi possível acessar a senha SSH. Desbloqueie o cofre do sistema e tente novamente.", "Could not access the SSH password. Unlock the system keychain and retry."),
        "workerFailed" => pick(locale, "O SSH funcionou, mas o CodeBun não iniciou no servidor. Confira a versão do Bun e se o sistema é Linux ou macOS.", "SSH worked, but CodeBun could not start on the server. Check the Bun version and make sure the server runs Linux or macOS."),
        "timedOut" => pick(locale, "O teste demorou demais. Confira a rede e se o servidor responde na porta SSH.", "The test timed out. Check your network and whether the server responds on the SSH port."),
        "refused" => pick(locale, "Conexão recusada. Confira a porta e se o serviço SSH está ativo.", "Connection refused. Check the port and make sure the SSH service is running."),
        "unknownHost" => pick(locale, "Endereço não encontrado. Confira o domínio ou o alias do OpenSSH.", "Host not found. Check the domain or OpenSSH alias."),
        "untrusted" => pick(locale, "O OpenSSH não confirmou a identidade do servidor. Verifique a impressão digital da chave no terminal antes de tentar novamente.", "OpenSSH could not verify the server identity. Verify the host key fingerprint in a terminal before retrying."),
        "sshMissing" => pick(locale, "Instale o cliente OpenSSH neste computador e tente novamente.", "Install the OpenSSH client on this computer and retry."),
        "bunMissing" => pick(locale, "O SSH funcionou, mas falta o Bun. Deixe o CodeBun preparar a conexão ou instale o Bun na máquina de destino.", "SSH worked, but Bun is missing. Let CodeBun prepare the connection or install Bun on the destination machine."),
        "runtimeUnsupported" => pick(locale, "O CodeBun não tem um Bun para o sistema dessa máquina. Instale o Bun nela e teste de novo.", "CodeBun has no Bun build for this machine’s system. Install Bun there and test again."),
        "runtimeDownloadFailed" => pick(locale, "Não foi possível baixar ou verificar o Bun. Confira o acesso à internet e tente de novo, ou instale o Bun na máquina.", "Could not download or verify Bun. Check internet access and retry, or install Bun on the machine."),
        "runtimeInstallFailed" => pick(locale, "Não foi possível instalar o Bun. Confira o espaço em disco e a escrita em ~/.local/share/codebun do usuário SSH.", "Could not install Bun. Check disk space and that the SSH user can write to ~/.local/share/codebun."),
        "saveFailed" => pick(locale, "Confira as permissões da pasta de configuração do CodeBun.", "Check the permissions of the CodeBun configuration folder."),
        _ => pick(locale, "Sem conexão. Confira o endereço, a rede e o acesso à máquina.", "Connection failed. Check the address, network and access to the machine."),
    }
}

const CONNECTION_PROBLEMS: [&str; 10] =
    ["denied", "vaultUnavailable", "workerFailed", "timedOut", "refused", "unknownHost", "untrusted", "sshMissing", "bunMissing", "offline"];

pub(in crate::screens::orchestrator::execution) fn is_connection_problem(status: &str) -> bool {
    CONNECTION_PROBLEMS.contains(&status)
}

pub(in crate::screens::orchestrator::execution) fn report_label(
    report: Option<&Value>,
    is_checking: bool,
    locale: &str,
) -> Option<String> {
    if is_checking {
        return Some(pick(locale, "Testando conexão…", "Testing connection…").to_owned());
    }
    let report = report?;
    let status = report["status"].as_str()?;
    if status != "connected" {
        return Some(guidance(status, locale).to_owned());
    }
    let mut labels = vec![pick(locale, "Conexão verificada", "Connection verified")];
    match report["browser"].as_bool() {
        Some(true) => labels.push(pick(locale, "Navegador disponível", "Browser available")),
        Some(false) => labels.push(pick(locale, "Sem navegador", "No browser")),
        None => {}
    }
    match report["executor"].as_bool() {
        Some(true) => labels.push(pick(locale, "Executor configurado", "Executor configured")),
        Some(false) => labels.push(pick(locale, "Sem executor", "No executor")),
        None => {}
    }
    match report["podman"].as_bool() {
        Some(true) => labels.push(pick(locale, "Podman disponível", "Podman available")),
        Some(false) => labels.push(pick(locale, "Verifique o Podman", "Check Podman")),
        None => {}
    }
    Some(labels.join(" · "))
}
