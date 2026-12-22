# Divulgacoes

Bot independente para publicar **uma mesma mensagem** somente nos grupos do WhatsApp que você selecionar manualmente.

## Requisitos
- Node.js 20 ou superior
- Termux (Android) ou outro terminal
- Uma conta WhatsApp para conectar

## Instalação no Termux
```bash
pkg update
pkg install git nodejs-lts
git clone https://github.com/RaquelSantos380/Divulgacoes-.git
cd Divulgacoes-
npm install
npm start
```

Na primeira execução, escaneie o QR Code exibido no terminal em **WhatsApp > Aparelhos conectados > Conectar aparelho**. A sessão fica na pasta local `auth/` e não deve ser enviada ao GitHub.

## Comandos
- `/grupos` — lista os grupos disponíveis e seus IDs.
- `/adicionar ID` — autoriza um grupo para receber as publicações.
- `/remover ID` — remove a autorização.
- `/selecionados` — mostra os grupos autorizados.
- `/mensagem seu texto` — define ou troca a mensagem.
- `/intervalo 30` — define intervalo em minutos (mínimo: 30).
- `/iniciar` — inicia o agendamento.
- `/pausar` — pausa novas rodadas.
- `/status` — mostra configuração e situação.
- `/teste ID` — envia a mensagem atual uma vez ao grupo informado, somente se ele estiver autorizado.
- `/ajuda` — mostra os comandos.

## Como funciona
- Cada rodada envia a mensagem configurada aos grupos autorizados, um por vez.
- Há uma pausa de 5 segundos entre grupos.
- O intervalo é contado a partir do fim da rodada anterior e nunca pode ser menor que 30 minutos.
- As configurações e o progresso da rodada ficam em `data/state.json`.
- Se o processo reiniciar no meio de uma rodada, os grupos já enviados naquela rodada são ignorados na retomada.

## Importante
Use somente em grupos que aceitam esse tipo de publicação e respeite pedidos para parar. O intervalo mínimo e a fila reduzem envios excessivos, mas não garantem ausência de restrições do WhatsApp. Não compartilhe a pasta `auth/`, pois ela contém credenciais da sua conta.
