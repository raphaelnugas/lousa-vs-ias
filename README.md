# Lousa vs IAs

Jogo de desenho em salas, no estilo Gartic. Uma pessoa escreve a palavra secreta e desenha; as IAs e as pessoas da sala chutam ao mesmo tempo. Os palpites pipocam como balões pela tela, sem dizer quem falou. Ganha quem acertar primeiro. Se ninguém acertar no tempo (2 minutos por padrão), todos veem o log de tudo o que foi falado.

As IAs podem ser qualquer modelo com visão que fale a API compatível com OpenAI (`/chat/completions`): OpenAI, OpenRouter, Groq, Gemini, Ollama, LM Studio, roteadores próprios etc. Cada uma precisa só de **Base URL**, **API Key** e **Modelo**.

## Como rodar

```bash
node server.js
# abra http://localhost:5173
```

Node 18 ou mais novo, sem `npm install`. No lobby: **Criar sala**, **Entrar em sala** ou **Configurações de IA**.

## Salas

- Para criar ou entrar numa sala, basta escolher um nome, sem cadastro. O nome vale enquanto a pessoa estiver na sala.
- **Convidar** mostra o link da sala. Quem abre o link escolhe o nome e já entra, sem senha.
- Quem clica em **Nova rodada** escreve a palavra secreta e desenha. Os outros veem o desenho ao vivo e chutam pela caixa embaixo da lousa.
- O relógio no topo esquerdo conta minutos, segundos e centésimos da rodada.
- A palavra secreta fica no servidor, que decide quem acertou. Os convidados nunca recebem a palavra.

### Ranking

O ranking fica ao lado da lousa:

- **1 ponto** para quem acerta primeiro, pessoa ou IA.
- **1 ponto** para quem desenhou, quando alguém acerta o desenho.

Quem entra na sala aparece com 0 pontos. Os pontos duram enquanto a sala existir; reiniciar o servidor zera salas e pontos.

## IAs

Em **Configurações de IA**, cada IA tem Base URL, API Key, Modelo e um **Nome no jogo** opcional, que é como ela aparece no ranking e no log.

- **Testar** manda o desenho de um sol e mostra o que a IA respondeu e quanto tempo levou.
- **Ver modelos** lista os modelos que a API oferece.
- As chaves ficam só no navegador de quem cadastrou. A sala vê apenas o nome da IA.

### Líder da sala

Quem cria a sala é o líder. As IAs do líder chutam em **todas** as rodadas, inclusive quando outra pessoa desenha: o desenho chega ao vivo no navegador do líder, e é de lá que as IAs veem a imagem. Só o líder vê o botão de IAs dentro da sala; os outros participantes não têm acesso às configurações.

O líder precisa estar na sala com a aba aberta para as IAs jogarem. Se ele sair, a liderança passa para quem está há mais tempo na sala, e as IAs passam a ser as do novo líder.

O jogo se adapta sozinho a cada API e guarda o que aprendeu: troca `max_tokens` por `max_completion_tokens`, ajusta ou deixa de mandar `reasoning_effort`, desliga o streaming quando ele não funciona e aumenta o limite de tokens quando um modelo responde vazio por ter gastado tudo pensando.

### Regras ajustáveis

- Tempo da rodada, idioma dos palpites e tamanho da imagem enviada.
- **Palpites por resposta** (padrão 3): cada um pipoca assim que chega, por streaming.
- **Pedidos simultâneos por IA** (padrão 2): um novo pedido sai assim que o desenho muda.
- **Raciocínio das IAs**: "Mínimo" deixa os modelos de raciocínio mais rápidos.
- Intervalo mínimo entre pedidos, para respeitar limites de taxa.
- As IAs podem ver os palpites errados das outras, sem saber de quem são.
- Dica opcional com o número de letras.

O acerto ignora maiúsculas, acentos, artigos e plural simples, e vale também quando a palavra aparece dentro de uma frase ("vejo uma plateia" acerta "plateia").

## Quem consegue entrar

- **Mesma rede ou mesma Tailscale:** o servidor escuta em todas as interfaces e o Convidar mostra os endereços certos. O Windows pode pedir para liberar o Node no firewall.
- **Pela internet:** rode o `server.js` num servidor (ou atrás de um proxy reverso) e inicie com `PUBLIC_URL=https://seu-endereço node server.js`, para os links de convite saírem com esse endereço.

### Proxy das IAs

O `server.js` também repassa as chamadas às APIs, para que nenhuma precise liberar CORS. Por segurança, o proxy só atende quem joga no mesmo computador do servidor; os outros chamam as APIs direto do navegador. Para liberar o proxy a todos (vira um proxy aberto, use com cuidado): `ALLOW_PROXY=all`.

O servidor abre a porta 5173 e mais 5174–5178, estas só para o proxy e só em `127.0.0.1`, porque o navegador limita 6 conexões por porta.

## Variáveis de ambiente

| Variável | Padrão | Para quê |
|---|---|---|
| `PORT` | `5173` | Porta do jogo |
| `HOST` | `0.0.0.0` | Interface em que o jogo escuta |
| `PUBLIC_URL` | — | Endereço usado nos links de convite |
| `EXTRA_PORTS` | `5` | Portas extras do proxy (só em 127.0.0.1) |
| `ALLOW_PROXY` | — | `all` libera o proxy para qualquer um |

## Atalhos da lousa

`P` caneta · `E` borracha · `G` balde · `1` `2` `3` espessura · `Ctrl+Z` desfazer · `Ctrl+Y` refazer
