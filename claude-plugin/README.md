# herdr-jev (Claude Code mod)

Mod do Claude Code que executa a política compartilhada do Herdr-Jev e acompanha seus resultados. A lista de modelos Claude continua servindo aos subagentes nativos; a delegação automática consome `executionStages`, incluindo outros CLIs permitidos pelo AI Harness.

## Delegação automática

Instalação, pelo gerenciador nativo de mods (não precisa de clone local):

```sh
claude plugin marketplace add flaviomartil/herdr-jev --scope user
claude plugin install herdr-jev@herdr-jev --scope user
```

Variante com um clone local (para desenvolver o mod):

```sh
claude plugin marketplace add /path/to/herdr-jev --scope user
claude plugin install herdr-jev@herdr-jev --scope user
```

### Renomeado de `harness` para `herdr-jev` (0.9.0)

O mod se chamava `harness@herdr-jev` e agora é `herdr-jev@herdr-jev`. Quem já tem o antigo instalado: rode `claude plugin uninstall harness@herdr-jev` e depois instale `herdr-jev@herdr-jev` (comandos acima). O nome do plugin é o namespace do Claude Code, então os ids mudaram:

| Antes | Depois |
| :--- | :--- |
| `harness:codex`, `harness:implementer`, `harness:reviewer`, `harness:reader`, `harness:mechanic`, `harness:consultant` | `herdr-jev:codex`, `herdr-jev:implementer`, … |
| `harness:sonnet-xhigh`, `harness:opus-high` e os demais tiers | `herdr-jev:sonnet-xhigh`, `herdr-jev:opus-high`, … |
| `mcp__harness__harness_plan` (e `_run`, `_status`, `_collect`, `_delegate`, `_wait`, …) | `mcp__herdr-jev__harness_plan`, … |

O que **não** mudou: o comando `/harness` (e `/harness review`, `/harness feature`…), os nomes curtos das ferramentas (`harness_plan`, `harness_run`, `harness_delegate`…) e as opções do mod. As opções (`userConfig`) ficam guardadas por id de plugin; depois de trocar, configure de novo `codex`, `delegation` e as demais que você tinha alterado. Se você tem `routing.json` ou regras que citam `harness:*`, troque para `herdr-jev:*`.

A delegação automática é opt-in: `autoDelegate` tem padrão `false`. Com `autoDelegate=true`, prompts humanos recebem estado `planning` antes do início do turno principal. Triagem, sondagens e lançamento são agendados fora do hook, cujo orçamento fixo no Claude é de dez segundos. O advisor deve aguardar a decisão antes de editar. Tarefas moderadas e arquiteturais usam o perfil do modelo exato da sessão, a ordem de destinos em `herdr-jev.yml` e sondagens nativas de disponibilidade. Modelo desconhecido, tarefa simples ou destino indisponível mantém execução direta. Eventos internos, comandos e trabalhadores não iniciam outra delegação.

Instruções explícitas como `não delegue`, `sem delegação`, `do not delegate`, `read only` e `apenas leitura` mantêm execução direta. O pipeline automático é de implementação; pedidos explícitos de leitura não iniciam um peer com acesso de escrita. Consults automáticos usam o transporte Claude existente; um perfil com consult em outro CLI recebe execução direta com motivo `consult_adapter_unavailable`.

Este mod habilita roteamento entre CLIs por padrão. `HERDR_JEV_CROSS_HARNESS` e `HERDR_JEV_EXCLUDE_CLIENTS` continuam limitando destinos quando definidos explicitamente; a configuração dos outros comandos Herdr-Jev permanece igual.

O mod requer Herdr para iniciar e supervisionar peers persistentes. Fora dele registra a decisão em modo shadow. No terminal interativo acompanha a cada cinco segundos; sessões headless coletam pelo tool `harness_collect`, sem manter um timer que impeça a saída do CLI.

`harness_status` mostra destino, modelo, estado e handoff limitado. `harness_collect` observa o trabalhador existente; quando ele retorna, executa os checks detectados do projeto e a revisão independente do plano. Sem script de testes detectável, usa `git diff --check HEAD` e revisão independente; isso não comprova execução de testes da aplicação. `verify=true` permite reconciliação explícita de um estado incerto. Um consult obrigatório devolve sua recomendação antes de `harness_delegate`; essa ferramenta registra a decisão do advisor após ler o consult.

A coleta observa workers em passos curtos. Checks e julgamento recebem até quatro minutos cada, dentro do limite de dez minutos de `process.run`; testes mais longos exigem verificação externa e reconciliação. `verify=true` explicitamente também pode iniciar a implementação original de um run criado que ainda não recebeu claim, sem criar um run substituto nem repetir tentativas já registradas.

Pedidos recebidos durante uma tarefa ficam em uma fila persistente de até 32 itens. `/queue` lista a fila numerada, `/queue rm <n>` remove um item, `/queue edit <n> <texto>` reescreve um item e `/before <tarefa>` põe uma tarefa na frente da fila enquanto há uma tarefa ativa. Os números seguem a última listagem de `/queue`; um item que já saiu da fila é recusado em vez de atingir o seguinte. Esses comandos só editam a fila, sem chamar modelo. Retomar a mesma sessão conserva pedidos de verificação pendentes. Consults registram a tentativa antes do lançamento; uma tentativa incerta exige reconciliação para evitar duplicação.

Decisão, tentativa e claim persistem no banco de tarefas do AI Harness antes do envio. Eventos repetidos não iniciam outra tentativa; timeout conserva o trabalho como incerto. Após 150 segundos, ausência confirmada de registro permite outra tarefa; tentativas registradas continuam exigindo reconciliação. Uma revisão deixa de ser válida quando o snapshot muda. Somente trabalhadores próprios, identificados pelo nome e pane, são fechados após handoff e validação.

O hook coordena a sessão com instruções e estado, sem negar ferramentas comuns. Isso não garante exclusividade: o advisor ainda consegue editar. Os peers usam a pasta da sessão e devem preservar o branch e alterações existentes; para alterações isoladas, abrir a sessão em um workspace isolado. O mod não cria branches nem aplica patches automaticamente.

Restrições de peers impedem novos envios. Coletar um resultado de uma tentativa já registrada continua permitido e não autoriza outro lançamento. O fallback `git diff --check HEAD` cobre alterações rastreadas; arquivos novos não rastreados dependem da revisão independente e de checks próprios do projeto.

`autoDelegate=false` impede novos envios e interrompe a coleta automática. Tentativas anteriores continuam identificáveis por `herdr-jev mod-status --session <id> --turn <id>` e `herdr-jev run-status <id>`.

Telemetria: `ai-harness observability-export --dry-run` mostra decisões, claims, início confirmado, handoff recebido, validação, falhas, incerteza, retomadas da observação e replays deduplicados. As razões de início e validação têm denominadores separados. O exportador percorre os registros um por vez e aplica a janela temporal, sem truncar os totais. A latência mede decisão até handoff, não duração de validação; a contagem de validados exige os dois estágios esperados, seus recibos e uma revisão ainda válida para o snapshot atual. Tokens e custo externo não medidos permanecem desconhecidos. Prompts, caminhos, respostas e erros brutos não são exportados.

A validade das revisões na telemetria reflete um snapshot Git por repositório em cada exportação. Alterações posteriores a essa captura aparecem na próxima exportação; a métrica não representa um bloqueio transacional do filesystem.

Multi Core e Threads orientaram a separação entre coordenação, destino e acompanhamento; Autotel orientou a instrumentação estrutural. [cdx](https://github.com/RedesignedRobot/cdx) confirma a utilidade de coleta periódica e identificação persistente; [typesafe-mod](https://github.com/BeLazy167/typesafe-mod) reforça triagem antes do turno. Usamos o cliente Jev existente, sem instalar dependências desses mods nem adotar resposta automática a perguntas ou permissões. O código apagado do Herdr HUD não foi recuperado no Archive.org.

## O que aparece

- Banda acima do prompt: uma linha só, sem borda, no formato do task-line. Da esquerda: botão `▸`/`▾`, glifo do estado (`●` claude rodando ou em review, `?` aviso precisa de você, `!` erro falha, `◆` aviso aprovada esperando o review do harness, `✓` sucesso tudo verificado com o título `Done`, `○` inactive planejado), título da tarefa atual (`wrap="truncate-end"`), barra que enche o espaço restante, `liquidadas/total`, percentual em negrito (sucesso, aviso, erro ou cor padrão conforme o estado), nota em negrito na cor do estado (`needs you`, `failed` ou `failed: <tarefa>` quando outra roda, `review`, `review pending|running|<status>`), tempo do worker atual, `approved N` em cinza e, à direita, os botões simples `Plan` (abre o pane), a contagem de pendências em aviso e `×` (esconde até o próximo plano). A barra usa fatias de `Box` com `overflow="hidden"` e `━` repetido (receita do frank-claude-cockpit), por isso preenche qualquer largura em terminal e desktop. No desktop uma sobreposição `position="absolute"` com um `Button plain` de NBSP faz a linha inteira alternar o cartão. `all verified` some sozinha após 20 s. Com workers externos rodando, a linha mostra também `N native · M external` em cinza (só quando `M` > 0); sem plano e com um run externo ativo, a banda do motor ganha apenas essa linha.
  - Expandida (`▾`): um cartão `round` com `borderDimColor`, `paddingX={2}`, `paddingY={1}` e `rowGap={1}` acima da linha, com uma linha por tarefa aberta (no máximo 4): `● <título> (papel · modelo · effort)`, a ferramenta atual em cinza no meio e o tempo (`12s`, `1m 48s`) alinhado à direita por `Box flexGrow`. O ponto segue o estado. Depois, `+N more · N done`. Começa recolhida.
- Pane `harness` (comando `/harness`), no estilo do painel Sessions do frank-claude-cockpit:
  - Cabeçalho: glifo do estado, objetivo em negrito, `planned <idade>` em cinza e, à direita, `Run ready`, `↻ review` e `✕` (fecha o pane). Embaixo, a barra do plano enchendo a largura e o percentual.
  - Caixa `round` em aviso `── Needs you ──` (só aparece quando há perguntas, como no human-in-the-loop): `☐ N task(s) for you` em negrito e, por pergunta, `☐ #n <tarefa> <idade>` em negrito, a pergunta na linha seguinte e `Done when: <checks>` em cinza.
  - Seções `Needs you N` (falhas e perguntas), `Working N`, `Approved N` (esperando o review do harness), `Queued N` e `Done N` (recolhida; o título abre). Cada linha: `▸`/`▾`, `◐` (rodando ou review) ou `●` na cor do estado, id curto, título (clique abre) e o tempo à direita; abaixo, `papel · modelo · effort` em cinza. Aberta (a tarefa rodando abre sozinha), mostra um bloco chave/valor com chaves cinzas alinhadas (`worker`, `tool`, `deps`, `reason`, `review`, `note`) e, para `failed` e `needs_you`, o botão `Rerun`.
  - Uma linha de aviso para advisor diferente de Fable e dados desatualizados, `N approved, harness review ...`, o último `herdr-jev review` e o rodapé cinza `pasta · advisor <modelo> · review <status|not run> · auto-run on|off · auto-review on|off`.
  - Seção `Scope · enforce · 12 of 74 skills · 9 of 41 agents`, recolhida; aberta lista o que ficou visível e o motivo.
  - Sem plano: `No plan yet. Ask the advisor for one.` e os botões.
  - Seção `External N`, com uma linha por run de `herdr-jev:codex`: glifo do estado, `codex · <modelo>` (o modelo que o run informou, ou `unconfirmed`), tempo decorrido (para ao terminar) e, à direita, o custo do worker; abaixo, a última linha emitida (sem caracteres de controle, cortada na largura do pane) ou, ao terminar, `patch <caminho>` e o resumo do `git diff --stat`. Fica abaixo das seções de tarefas e também aparece sem plano. Guarda no máximo 12 runs.
  - Última linha do pane: `ctx ██████░░░░ 120k/200k · 5h 23% · week 7%`, lida de `$.session.usage()` (chamada simples, sem `breakdown`, sem custo de tokens) e atualizada pelo hook `session.measure`. Cinza abaixo de 85%, aviso a partir de 85%, erro a partir de 95%, no mesmo ponto de corte da cota no cabeçalho do pane (`levelHue`). Dado ausente não aparece (nunca vira 0).
  - Custo por worker: o hook `turn.step` soma, por `agentId`, os tokens do chunk `stop` (entrada, saída e cache). A linha `worker` de cada subagente nativo e a linha de cada run externo mostram `in 1.5k out 250 cache 11k`; depois que o worker termina, o total fica na linha `tokens` (e `review tokens`) da tarefa.
- Barras do plan-progress no pane `/jev`: o plugin `plan-progress` guarda as barras no atom de sessão `plan-progress.plans`, que o herdr-jev lê sem depender dele (valor ausente, vazio ou fora do formato vira lista vazia; títulos saem sem códigos de controle e com segredos mascarados). O bloco fica fixo no topo do pane, logo abaixo da linha de abas, nas abas `Agents`, `Evidence` e `Doctor` (a `Tasks` mostra a lista completa no lugar dele, então nenhuma aba fica sem progresso), com um bloco `Plan · <título>` por plano aberto (no máximo 3): `Stage k/N · <nome>`, o passo ativo e a linha `Plan (feitos/total)` com a barra contínua e o percentual, no mesmo estilo do rodapé do Swarm Grid. Título, etapa, passo ativo e nota quebram em até 2 linhas dentro da largura do pane (reticências só se passar de 2). O bloco tem orçamento de altura (um terço da altura do pane, entre 4 e 10 linhas): se os planos não couberem completos, cada um mostra só título e barra e, se ainda passar, só o primeiro plano mais `+N plans · Tasks tab` (clicável, como do quarto plano em diante). Texto com emoji ou CJK é cortado em caracteres inteiros e medido em colunas do terminal. Em pane estreito a barra encolhe até sumir antes de o texto quebrar e o rótulo vira só `feitos/total`. `needs_input` e `error` ganham a etiqueta `needs you` ou `failed`, o glifo `!` ou `✗` e a nota do plano na cor de aviso ou de erro. Um plano em andamento com `stale: true` (campo opcional do registro) ganha a etiqueta `stale`, o glifo `○` e a cor apagada. Um plano `done` fica `done` por 5 s (mesmo prazo de recolhimento do plan-progress, contado de `endedAt`) e some. A aba `Tasks` lista, no lugar do bloco e com a barra de cada plano (todos os planos abertos, não só 3), cada etapa e cada passo com `✓` feito, `●` ativo, `○` pendente, `✗` falhou e `–` pulado (os subpassos aparecem só sob o passo ativo ou com erro), e o badge dela ganha ` · N` com a contagem de planos abertos (planos `done` não entram).
- Contrato `herdr-jev.plansHosted` (atom booleano, padrão `false`): vale `true` só enquanto a conferência de `$.ui.panes()` confirma o pane `jev` colocado e visível (`isPlaced` e `isShown`), e o plan-progress deve esconder as barras inline quando ele for `true`. Como o bloco fica fixo nas abas `Agents`, `Evidence` e `Doctor` e a `Tasks` mostra a lista completa com a barra de cada plano, visível significa que as barras estão desenhadas, seja qual for a aba ativa. Um render sozinho não liga o atom: o primeiro render fora do placement `widget` agenda a conferência (timer de 1 ms, porque o motor proíbe escrever estado durante o render) e só um pane confirmado grava `true`; a conferência se repete a cada 2 s enquanto o pane está visível. Cai para `false` em `ui.close` do pane `jev`, no `session.end` (exceto `clear`), quando o pane vira `widget`, quando a conferência o mostra fora da lista, não colocado ou atrás de outra aba (o motor não avisa essa troca, então a queda leva até 2 s) e quando `$.ui.panes()` falha ou trava (na dúvida, `false`: mostrar as barras duas vezes é aceitável, ficar sem elas não é); depois de uma falha a conferência continua a cada 2 s. A confirmação vale 5 s: sem uma conferência nova com sucesso nesse prazo (por exemplo, `$.ui.panes()` travado), o atom volta a `false`. O placement `widget` grava `false` na hora, sem esperar `$.ui.panes()`. Respostas atrasadas de `$.ui.panes()` de uma conferência já superada (pane fechado, trocado ou conferido de novo) são descartadas. Sem pane aberto o atom fica `false` e o plan-progress mostra as barras inline como antes.
- Se o modelo da sessão não for Fable, o pane avisa; o mod continua funcionando.

## Scope

Reduz o que o modelo enxerga (listagem de skills e agentes) sem apagar nada e sem bloquear nada. Porta do mecanismo do harness-scope (MIT, shimo4228): `prompt.attachment` do tipo `skill_listing`, `agent.offer` e o recibo por `$.ui.log`. Em vez de arquivos de perfil estáticos, a lista permitida vem do AI Harness e do Jev. Não foram portados os denies de `tool.call` e `tool.describe` nem o filtro de arquivos de instrução: CLIs, regras obrigatórias e skills chamadas de propósito continuam. Uma skill escondida da listagem ainda roda se for chamada.

Skills mantidas, na ordem do motivo:

1. `project` e `built-in`: skills cuja origem é `projectSettings` ou `built-in` em `$.session.usage({ breakdown: 'summary' })`.
2. `invoked`: qualquer skill que você chamou com `/nome` na sessão (observado em `prompt.submit`).
3. `always`: `alwaysAllowSkills` (padrão `writing-clearly-and-concisely, harness-router, herdr-jev, ai-harness-context, plugin-authoring, promote, code-review, simplify`), também com prefixo de plugin (`plug:code-review`).
4. `skill-select`: `selected[].name` e `cliSelected[].name` de `ai-harness skill-select --no-shadow-relevance --client claude --query <consulta> [--runbook <id>]`. Roda no `session.start` (depois do `next(e)`, sem bloquear) com a consulta `<pasta> session` e de novo a cada `harness_plan` com o objetivo.
5. `route-turn`: `decision.skill` de `herdr-jev route-turn <texto> --json` a cada prompt (limite de 2 s, falha ignorada, nunca bloqueia).

Agentes mantidos: os embutidos (`general-purpose`, `Explore`, `Plan`, `claude-code-guide`, `statusline-setup`, `PlanChecker`), `herdr-jev:*`, os agentes do projeto (`source` `projectSettings`) e `alwaysAllowAgents` (padrão: os agentes do ROUTER do AI Harness). O resto (`unused-agent`, `extra-agent`, `pr-review-toolkit:*`, agentes depreciados) recebe `{ isOffered: false }`.

`scopeMode`: `enforce` (padrão) esconde; `report` não esconde nada mas calcula o recibo (`would hide`); `off` desliga tudo. `runbook` (vazio por padrão) vai em `--runbook`.

A listagem espera até um segundo pela seleção pendente. Se demorar mais, as skills continuam disponíveis e a seleção termina em background. A flag dispensa a consulta de relevância em modo `shadow` e mantém a decisão em modo `live`. Se uma CLI antiga rejeitar explicitamente essa flag, o plugin repete a consulta uma vez sem ela.

Falhas: se o `skill-select` falha, o escopo fica `partial` e nenhuma skill é escondida; formato de listagem desconhecido ou skills do projeto ilegíveis deixam o texto passar sem mudança, com uma linha cinza em `$.ui.log` uma vez só. O escopo zera em `/clear` e `resume` (`classic.SessionStart`). `/harness scope` mostra o recibo (itens mantidos por motivo, escondidos, notas) só na tela; o pane tem a seção `Scope` recolhida.

Limite conhecido: o runbook não é detectado sozinho. O `ai-harness skill-select` roda sem `--runbook` (aceita) e só usa `runbook` quando configurado, então as CLIs que dependem de runbook só aparecem com ele.

## Claims

Aviso determinístico, sem modelo, para resposta que declara verificação que nada no turno sustenta. Adaptado do anti-cheat do pourya7/claude-code-mods (MIT), sem a banda de jogo, sem sprites e sem o prompt de desafio. Só avisa: não nega chamada de ferramenta, não segura nem encerra turno e nunca envia prompt. Na dúvida, não avisa.

- `turn.complete` da sessão principal (`reason: answer`) extrai afirmações da resposta, uma por tipo: `test` (`tests pass`, `testes passaram`), `lint` (`typecheck clean`, `typecheck limpo`), `build`, `ci` (`CI is green`, `CI verde`) e `verified` (`verified`, `verificado`, `all checks pass`, `todos passaram`). A palavra de sucesso precisa fechar a oração (pontuação, fim do texto, travessão, `(` com número, `after|depois`, `with no errors|without any errors|sem falhas` ou `and|but|e|mas`; advérbios como `successfully` e `com sucesso` são aceitos): `the build passes arguments` não é afirmação. Negação, condição, instrução (`confirm`, `before`, `check that`), plano (`when`, `after`, `quando`, `depois que`), esperado (`expected`, `esperado`), relato de terceiros (`says`, `answered`, `reported`, `disse`, `informou`) e relato misto (a mesma frase, antes ou depois da afirmação, tem um verbo de falha `fails|failed|falhou` ou um número maior que zero antes de `errors|failures|erros|falhas`, sem `no|none|nothing|not|zero|0|sem|nenhum|nada|não` até duas palavras antes; `all tests pass and the error is fixed` e `typecheck is clean, no type errors` continuam sendo afirmação; uma falha que a própria frase diz corrigida, antes da afirmação (`fixed|resolved|gone|corrigi|resolvi`), não cancela a afirmação, a menos que a frase também diga `still|ainda|remain|restam`), critério de aceite, checklist `- [ ]`, linha de tabela, pergunta, bloco de código, código em linha, texto entre aspas e citação (`>`) não são afirmação.
- `tool.call` (Edit, Write, NotebookEdit e Bash) alimenta o log da sessão. Uma edição vale como edição só se o arquivo estiver dentro da raiz da sessão (`$.session.root()`, que um `cd` no shell não move), não passar por `.claude/worktrees/` abaixo dela e não terminar em `.md`; numa sessão aberta dentro de um worktree, o próprio worktree é a pasta da sessão e os irmãos e o checkout principal ficam de fora. Os prefixos `(`, `{`, `if`, `while`, `exec`, `command`, `time`, `corepack`, `nice [-n N]`, `sudo [-u user]`, `timeout [-s SIG] [-k N] N`, `env [-u NAME] VAR=valor`, `VAR=$(...)`, `rtk [-u] [test|err|proxy|summary]`, `docker compose [-f arquivo] exec|run [flags] serviço`, `docker-compose` e `docker exec [flags] contêiner` são removidos antes de classificar, `bash|sh|zsh -c|-lc "..."` no começo de um comando é classificado pelo texto de dentro, strings entre aspas que apontam para `/tmp`, `/var/tmp`, `/dev` ou `$VAR` contam como alvo fora da árvore, o corpo de heredoc é ignorado e `<<<` e `<<` aritmético não são heredoc. Bash que escreve na árvore (redirecionamento, `sed -i[sufixo]`, `tee`, `mv`, `rm`, `git checkout <ref>`, `git restore`, `git reset --hard`, `--fix`, `--write`) também invalida a evidência; criar branch, `git -C <pasta fora da sessão>`, `git add`, `git commit`, `git stash list`, `git merge-base`, alvos em `/tmp` e `/dev` e qualquer chamada que o engine marque como `isReadOnly` não. Bash de teste, typecheck/lint, build ou leitura de status de CI depois da última edição é evidência do tipo certo (`pnpm --filter x test`, `bun --cwd x test`, `claude plugin test`, `herdr-jev review`, `az pipelines`, entre outros); `verified` aceita qualquer um. CI vale depois do último `git push` que não seja `--dry-run`. Execução com erro ou interrompida não é evidência; se um comando composto falha com mais de um tipo de check, nenhum tipo é culpado nem creditado. Sem nenhuma edição na sessão, nada é avisado; uma afirmação de CI também fica quieta quando não houve edição nem push.
- Subagentes: o engine atribui as chamadas pelo `agentId`. A edição de um subagente invalida a evidência só quando o arquivo está na pasta da sessão; o Bash de um subagente nunca conta como edição; a execução bem-sucedida de um subagente conta como evidência e uma falha dele nunca é apontada; a resposta de um subagente nunca é checada.
- A banda acima do prompt ganha uma linha por aviso (até 3, depois `+N more unverified`), na cor `warning`: `unverified: "all tests pass" · no test ran after the last edit`. O hook chama `next(e)` e acrescenta as linhas ao que veio, então a banda do plano e a de outros mods continuam. O mesmo texto vai ao transcript por `$.ui.log` no `turn.complete`, para ficar junto da resposta. O início do próximo turno (`turn.start`, ignorado se trouxer `agentId`) limpa o aviso, seja qual for a origem do turno; `/clear` (`session.end` com `reason: clear`) zera o aviso e o log; a próxima resposta recalcula. O `TurnStartInput` não traz `agentId`, então o mod assume que `turn.start` é só do loop principal.
- Estado em `herdr-jev.claimLog` (últimas 200 entradas, comando guardado com até 80 caracteres) e `herdr-jev.claimWarnings`. Falha ao gravar vai para o log de debug. Sem opção de configuração.

Limites conhecidos (falsos negativos aceitos pela regra de não avisar na dúvida):

- Status de saída escondido (`| tail`, `|| true`, `; echo`) conta como passou.
- Leitura de CI que sai com 0 mesmo com CI falhando (`gh run view`, `gh pr view`, `az pipelines`) conta como evidência.
- Edições feitas por scripts ou geradores de código (`python gen.py`, `node codegen.js`, `pnpm db:migrate`) não são vistas.
- Ferramentas de shell via MCP são invisíveis ao mod.
- O estado nasce vazio depois de `resume`; evidência de antes não é lembrada.
- Comandos com mais de 64 KB (sem contar corpos de heredoc) não são classificados (nem evidência nem edição) e o desembrulho de prefixos e de `xargs` para em 16 níveis.
- `sh -c "..."` depois de `docker compose run`, `watch` e `php bin/console lint:*` não são reconhecidos como evidência.
- O Bash de um subagente rodando em outro worktree conta como evidência do loop principal, porque o mod não sabe em qual árvore ele rodou.

## PR gate

Quando um Bash vai criar ou atualizar um pull request, o mod anexa ao resultado da ferramenta o status do review do harness. Só contexto para o modelo: nunca nega a chamada, nunca reescreve o comando e não toca no resultado do motor além de acrescentar uma linha. Se o resultado volta `deny` ou `isError`, nada é acrescentado.

Ordem que mantém o `ready`: commitar, revisar, abrir o PR. O harness revalida o review contra o snapshot atual do git e, confirmado em teste contra o `ai-harness` real em um diretório de estado temporário, um review `ready` vira `pending_verification` quando o conteúdo revisado é commitado ou quando aparece um arquivo novo não rastreado; revisar depois do commit continua `ready` ao trocar branch, remoto ou config. Quem lê o status também apaga a linha `ready` (a leitura reinicia a verificação), por isso o mod guarda o status do review e a hora e sabe dizer `stale`.

Qual identidade é lida. O `herdr-jev review` grava o resultado sob um `session` gerado (`jev-review-<hex>`) e usa a raiz do git como `cwd`; a própria sessão do Claude zera sua identidade a cada chamada de ferramenta que não é leitura (inclui `git commit`). Por isso o gate não consulta a sessão do Claude. O mod guarda `client`, `session`, `cwd`, status e hora de cada review, por raiz de repositório, de três origens: `/harness review`, o botão `Refresh review` e `autoReview`; e um `herdr-jev review` rodado pelo modelo em um Bash (com ou sem `--json`, também atrás de `rtk -u`, `timeout`, `env` etc.), lido do resultado da própria chamada (`Review session <id> (<client>) in <cwd>` e a última linha `Status: ...`, ou o relatório JSON). Só é guardado quando o `herdr-jev review` está sozinho na chamada ou depois de um único `cd <caminho literal> &&`; qualquer outro comando na mesma chamada (`cat`, `echo`, `| tee`, `&& gh pr create`) impede o registro, para que texto impresso por outro comando não se passe pelo cabeçalho ou pelo status. O status vem só da última linha não vazia. Por isso `herdr-jev review --council` em modo texto não é guardado (o bloco do conselho vem depois do `Status:`); use `--json` nesse caso. Uma execução que falhou ou cuja saída não pode ser lida não é guardada. O gate chama `ai-harness review-status --client <client> --session <session> --cwd <raiz>` com a identidade guardada para a raiz do repositório do PR.

Onde fica. Em `herdr-jev.reviewIds` (estado do Claude Code, que sobrevive a um reload do código do mod e se perde com a sessão) e, como o plano, em `$.store` sob `reviewIds:<id da sessão>`: o gate lê o estado e, se ele estiver vazio, o `$.store`. Um review rodado em outro processo ou terminal fora da sessão, ou depois de a sessão mudar de id, não é encontrado; o gate não adivinha sessões. Um `herdr-jev review && gh pr create` na mesma linha não registra o review e lê o status antes de ele rodar.

Status possíveis e o aviso:
- `ready`: `Review status read before the PR command for <raiz>: ready.`
- `stale`: havia um review `ready` guardado e o harness agora devolve `pending_verification`. O aviso diz a hora do último `ready`, que o checkout mudou (um commit ou um arquivo novo não rastreado conta) e a ordem commit, review, PR. Nunca diz que não há review.
- `none`: o mod não tem review guardado para o repositório. Diz só isso e como produzir um: `herdr-jev review` em um shell (achado por este check) ou `/harness review`; se o PR é de outro checkout, nomeia o checkout e manda rodar `cd <raiz> && herdr-jev review` lá, porque `/harness review` revisa a pasta da sessão.
- `pending_verification`, `pending_review`, `changes_required`: diz que não há review independente pronto e a ordem commit, review, PR.
- `unknown`: só diz que o status não pôde ser lido.

O que é detectado, só quando o shell de fato executaria. O comando é lido por um lexer de passagem única (aspas, `\` + quebra de linha, comentários, heredocs com vários marcadores por linha, `<<<`, `$(...)`, `$((...))` e `((...))`, crases, definições de função e atribuições de array, que não executam) e cada comando simples é analisado depois de pular atribuições de ambiente e wrappers (`env`, `sudo`, `timeout`, `nice`, `ionice`, `xargs`, `rtk`, `rtk -u`, `rtk proxy`, `command`, `exec`, `nohup`, `setsid`, `stdbuf`, `if`, `while !`, `then`, `do`):

- GitHub: `gh pr create|new|edit|ready` (com `-R/--repo` antes ou depois de `pr`), `gh api` com método de escrita em `repos/<o>/<r>/pulls[/<n>]`, `curl`/`http`/`wget` de escrita em `https://api.github.com/repos/<o>/<r>/pulls[/<n>]` ou em um host Enterprise com `/api/v3/`.
- Azure DevOps: `az repos pr create|update`; `curl`/`http`/`wget` de escrita em `.../_apis/git/repositories/<repo>/pullrequests[/<id>]`, ou numa base em variável (`${API_BASE}/git/repositories/${REPO}/pullrequests`, o formato do skill de PR do SampleCorp). O casamento vale só para o operando URL (sem espaço, começando por `http(s)://` ou por uma variável), nunca para o valor de `-d`, `-H` ou item httpie; com host literal exige `/_apis/`. Escrita é `-X/--request POST|PATCH|PUT`, `--method`, ou dados (`-d`, `-d@arquivo`, `--data*`, `--json`, `-F`, `--post-data`, itens `chave=valor` do httpie; `chave==valor` é consulta) sem `-G`. GET nunca casa; comentários em `.../pullrequests/<id>/threads` também não.
- Fora: `git push`, heredocs, texto entre aspas, comentários, `echo`, `--help`/`-h`, `--dry-run`, `gh pr ready --undo`, definição de função e `cmd=(gh pr create)`. `--web` conta como criação, de propósito.
- Bitbucket fica de fora: não existe CLI `bb` aqui.

Limites declarados, não seguidos: `bash -c '...'`, `sh -c`, `eval`, heredoc entregue a um shell, alias do `gh`, `az devops invoke`, `curl` com a URL montada em variável de comando, mutações GraphQL, a chamada de uma função de shell que contém o comando, expansão aritmética com mais de 512 caracteres.

Diretório. Só um `cd <literal> &&` simples e inicial é seguido. Qualquer outra forma (`cd a; ...`, `cd a` em linha própria, `(cd a && ...)`, `pushd`, `cd` no meio da cadeia, `cd -P`, `cd --`, espaço escapado, `FOO=1 cd`, dois `cd`, `cd a || ...`, `cd $VAR`) dá status `unknown`, nunca o diretório da sessão. O diretório vira a raiz do git (`git rev-parse --show-toplevel`) e aparece no aviso. Também dá `unknown`: `--repo/-R` ou `--repository` que não bate com um remoto do checkout; um repositório vindo de variável (`${REPO}`: "repository comes from a variable"); `GH_REPO=` no comando; `gh pr create --head` ou `-H`; `gh pr edit|ready` com número, URL ou argumento posicional, `az repos pr update --id` e PATCH por REST, que miram um PR que pode não ser a mudança revisada aqui. `{owner}/{repo}` em `gh api` é este checkout. Qualquer falha de leitura (processo, JSON inválido, objeto sem `status`, status fora de `^[a-z_]{1,40}$`) vira `unknown` e o comando roda mesmo assim. Só o `null` de topo é `none`. A causa mostrada é uma frase fixa; nada de stderr é repetido.

Atraso. A raiz do git e os remotos são lidos em paralelo, 2 s cada; o status tem 5 s. Pior caso: 7 s (2 s de git + 5 s de status), contra 15 s antes (três leituras em série de 5 s).

Custo do detector: linear no tamanho do comando (lexer de passagem única; aninhamento de `$(` limitado a 48 níveis; a busca do fim de `((` olha no máximo 512 caracteres por ocorrência); o teste lê 400 KB entre aspas, 60 mil `<<`, 20 mil `$(` e 150 mil `((` em poucos segundos no total.

`prGateAsk` (padrão `false`). Ligado, quando o status é conhecido e não é `ready` (`none`, `stale`, `pending_*`, `changes_required` perguntam; `unknown` e `ready` não), o hook `tool.check` troca um `allow` do motor por `{ decision: 'ask', reason }` (objeto limpo, sem `rule`/`hook`); um `deny` ou um `ask` do motor passam como vieram. A chamada fica marcada pelo `tool_use_id` enquanto o `tool.call` está em curso e é solta no `finally`. Coberto por teste: pergunta só para o id em curso, não para outro id nem sem id, não depois do retorno e nunca com a opção desligada. Não verificado sem uma sessão real: que o motor dispara `tool.check` dentro do `next(e)` com o mesmo `tool_use_id`; que em `dontAsk` ou headless um `ask` de hook é recusado, o que na prática vira `deny`; e o que `next(e)` devolve depois que a pessoa responde Não. Por isso fica desligado. Não existe modo `deny`.

## Créditos

Layouts e técnicas de render inspirados, com trechos adaptados, em projetos MIT: muellerei/task-line (linha e barra da banda), zycck/claude-mods plan-progress (linhas de agente, dobras, glifos), whats-agent-doing (cartão expansível e linhas de worker), human-in-the-loop (caixa `Needs you` e `☐`), Nongfsq/frank-claude-cockpit (barra proporcional, espaçador `flexGrow`, linha clicável, seções do painel Sessions), shimo4228/harness-scope (mecanismo do Scope), pourya7/claude-code-mods anti-cheat (detecção de afirmações e classificação de evidência do Claims) e pourya7/claude-code-mods `co-op` (MIT, Copyright (c) 2026 Pourya: o tratamento de aspas, heredoc e substituição de comando, o prefixo de comando e o `cd` inicial do PR gate, reescritos aqui como lexer; ver `NOTICE`).

## Como carregar

```
claude --plugin-dir /caminho/para/herdr-jev/claude-plugin
```

Validar e testar:

```
claude plugin validate claude-plugin
claude plugin test claude-plugin
```

## Ferramentas

| Ferramenta | Entrada | O que faz |
| --- | --- | --- |
| `harness_plan` | `objective`, `tasks[{ title, deps?, paths?, checks?, role? }]` | Roda `herdr-jev models list --json --client claude` uma vez e `herdr-jev triage <tarefa> --json` por tarefa, atribui papel e devolve o plano com ids estáveis `hp-<8 hex>`. Recusa trocar o plano enquanto houver workers rodando. |
| `harness_run` | `taskId?` | Com `taskId`, roda a tarefa. Sem, roda toda tarefa `proposed` com dependências prontas, até `maxWorkers`. Chamar duas vezes (ou em paralelo) devolve o `agentId` existente, nunca spawna de novo. Tarefa de advisor é marcada `done`. |
| `harness_status` | nenhuma | Resumo em texto do plano, workers, pendências, último review. |

As ferramentas aparecem para o modelo como `mcp__herdr-jev__harness_plan`, `mcp__herdr-jev__harness_run` e `mcp__herdr-jev__harness_status`. `harness_plan` e `harness_run` recusam qualquer chamada que traga `agentId`: só a sessão principal planeja e dispara workers.

## Juiz e delegação (opção `delegation`, desligada por padrão)

O juiz (`src/judge/`, cópia em `hooks/judge-core.ts` via `bun scripts/sync-rules.ts`) lê o texto da tarefa e devolve classe, worker, modelo, effort e motivo. Sem chamada de rede nem de modelo.

| Classe | Worker padrão | Effort |
| --- | --- | --- |
| explore, search, summary, mechanical | Haiku 5.5, ou `codex` luna, ou `agy` flash | low, ou high se a tarefa for grande |
| feature, fix | Haiku 5.5 (codex terra, agy pro) | xhigh no Haiku; medium em codex e agy |
| review | Opus 5.5 em contexto novo (codex sol, agy pro) | high |
| architecture | só a pedido explícito (`use fable`, `T0`, dica `architecture`) | high |

Ids de modelo vêm de uma tabela genérica pública, sobrescrita por `~/.config/jev/models.local.yml` (grupos `claude`, `codex`, `agy`, uma chave por tier). `codex` e `agy` só entram se `command -v` os achar; sem eles o worker volta para subagente Claude.

Com a opção ligada:
- `session.start` registra um tipo por par modelo e effort: `herdr-jev:haiku-low`, `herdr-jev:haiku-high`, `herdr-jev:haiku-xhigh`, `herdr-jev:sonnet-medium`, `herdr-jev:opus-high`, `herdr-jev:fable-high`.
- `harness_delegate` aceita `tasks: [{ task, class?, size?, prefer?, cwd?, tab? }]` (sem `tasks` mantém o comportamento antigo de aceitar a consulta). Devolve os `runId` na hora, até `maxWorkers` rodando e o resto na fila. `harness_wait({ runIds, mode?, timeoutMs? })` devolve o estado e o resultado de cada um.
- Runs de `codex` e `agy` rodam de verdade pelo wrapper `herdr-jev worker-run` (ver Panes). O `runId` volta na hora e `harness_wait` lê o `events.jsonl` do run.
- O hook `agent.spawn` corrige chamadas diretas da Agent tool: implementar (feature, fix) vira Haiku em xhigh, qualquer que seja o modelo pedido, desde que o texto tenha uma classe reconhecida (sem classe reconhecida, um spawn já em haiku, ou em sonnet sem tipo `harness:`, fica como está), review vira Opus, explorar vira Haiku, effort errado vira o tipo certo. Nunca sobe de tier para implementar. Todo brief ganha o prefixo "Passo 0: localizar e seguir as skills que cobrem a tarefa; reportar quais usou." Se a reescrita falhar, nega com a instrução de usar `harness_delegate`.

## Panes (opção `panes`, desligada por padrão)

Precisa de `delegation`. Cada delegação a `codex` ou `agy` roda sob `herdr-jev worker-run`, que grava `~/.local/state/herdr-jev/runs/<run>/events.jsonl` (`start` com `pid` e `pgid`, `out` por linha, `exit` com código e cauda da saída). Com `panes` desligada o mesmo wrapper roda em segundo plano, sem pane. Ligada, o worker ganha um pane na mesma aba, com título `<nome> · <cli>`.

- Detecção do host: ambiente herdr (`HERDR_PANE_ID`), depois `$TMUX`, depois Ghostty no macOS (AppleScript, sem teste em terminal real), depois segundo plano. `HERDR_JEV_PANE_HOST` força um deles.
- No máximo 3 panes visíveis (`maxWorkers`). O 4º entra na fila e abre quando um termina. Sucesso fecha o pane após 30 s; erro deixa o pane aberto.
- Worker: `codex exec -p <perfil>` (perfil em `~/.codex/<nome>.config.toml`, senão `--model`) com o prompt no stdin, `agy --model M --effort E --dangerously-skip-permissions -p=<prompt>`, `claude -p --model M --effort E` com o prompt no stdin. Timeout absoluto de 30 min e de inatividade de 5 min matam o grupo de processos inteiro.
- Esc no turno principal ou `/harness close` mandam SIGTERM ao `pgid` gravado. O fim da sessão marca os runs em segundo plano como `interrupted`.
- Comandos: `/harness tab <feature>`, `focus <nome>`, `close <nome>`, `restart <nome>`, `send <nome> <texto>`, `layout save` e `layout restore`. `close` e `restart` de worker em execução pedem `--yes`. `layout restore` reabre runs terminados com `watch` e só oferece `restart` para os interrompidos, nunca reexecuta.
- `watchClaudeAgents` (padrão `false`): com `panes` ligada, abre um pane só de leitura para cada subagente Claude delegado.
- Falha de worker: ver Failover e espera.

## Failover e espera (opção `failover`, desligada por padrão)

Workers: `herdr-jev worker-run --failover [--chain cli/modelo,cli/modelo]` roda a cadeia dentro do próprio wrapper, sem o Claude aberto. Cada tentativa vira um `Outcome` (`Success`, `Quota`, `Auth`, `Transient`, `Failed`, `Timeout`) por parser de CLI em `src/failover/outcome/<cli>.ts`. Saída não reconhecida vira `Failed`.

- `Transient` (429 sem quota, 5xx, conexão): até 2 retries no mesmo alvo, com `Retry-After` quando existe, senão 2 s e 8 s com jitter. `Quota`: lockout até o reset lido da mensagem do CLI, senão 30 min, e vai ao próximo. `Auth`: lockout do CLI. `Timeout`: 1 retry. `Failed`: próximo uma vez, de novo devolve. Erro de requisição nunca vai a fallback. Teto de 6 tentativas.
- Cadeia vazia por lockout: o wrapper espera o menor `until` (contagem no pane) e retoma sozinho, até 6 h.
- Estado em `~/.local/state/herdr-jev/health.json` (lockouts por `cli/modelo`, breaker por CLI com 3 falhas, 5 s dobrando até 120 s) e `route-log.jsonl`. Escrita atômica com lock de PID e expiração em 10 s. `HERDR_JEV_HEALTH_DIR` troca a pasta. `herdr-jev health check|lock|clear|gc --key cli/modelo` expõe o estado.
- Cadeia por classe (com `delegation` e `failover`): cheap (explore, search, summary, mechanical) `codex luna, agy flash, claude haiku`; mid (feature, fix) `claude haiku, codex terra`; review `claude opus, codex sol`; architecture `claude fable, codex astra`. Override em `~/.config/jev/models.local.yml`: `chains:` com uma linha por classe, ex. `search: agy/flash, claude/haiku-high`. Alvos sem o CLI instalado ou com lockout no `health.json` são pulados (se todos estiverem travados a cadeia inteira vai ao wrapper, que espera). Os alvos externos seguintes vão em `--chain` ao `worker-run`. Alvos `claude` ficam fora do wrapper: a delegação cai neles via `$.agent.spawn` quando o wrapper reporta a cadeia esgotada (nunca em erro de requisição), e de um claude que falha vai ao próximo externo.

- `agy` roda com stdin fechado. Texto de OAuth ou "Authentication required" no começo da saída mata o grupo na hora, vira `Auth` e trava `agy/*`. Timeout esgotado conta no breaker. O teto de 6 tentativas é da tarefa inteira: a delegação passa `--attempts-left` e soma o que o wrapper e os passos claude já gastaram.
- Limite conhecido: o engine não separa erro de requisição de erro de servidor no `turn.complete` de um subagente claude. Só `reason: error` cai no próximo da cadeia (refusal e abort não caem).

Turno principal: com a opção ligada, um `turn.step` sem resposta troca uma vez para o tier abaixo (opus, sonnet, haiku) enquanto houver budget. Se o turno termina em erro, um diagnóstico mínimo via `$.model.complete` (no máximo uma vez a cada 5 min por modelo, pulado com lockout ativo) separa quota (429), login (401) e sobrecarga. O diagnóstico grava o lockout com validade (quota 30 min, `overload` 5 min); cancelar a espera limpa o lockout. Quota e sobrecarga abrem a espera: timer do `session.start`, contagem na band, sonda em 1, 2, 5, 10 e 15 min quando não há horário. Ao liberar, o mod avisa e pergunta se continua. `autoResume` envia sozinho. Qualquer prompt, Esc ou `/harness wait cancel` cancela. `/harness wait` mostra o estado. Teto de `maxWaitMinutes` (360).

## Modelos

Todo modelo e effort vem de `herdr-jev models list --json --client claude`. O mod não tem nomes de modelo próprios. O spawn usa o `cliModel` exato (por exemplo `claude-sonnet-5-5`) e o tipo de agente é registrado com esse modelo e o effort do papel, mapeado para o Claude Code: `standard` vira `medium`, `high` fica `high`, `xhigh` fica `xhigh`. Se o effort de uma tarefa diferir do registrado, o tipo é registrado de novo antes do spawn, sob o mesmo lock do spawn.

Os quatro tipos (`herdr-jev:implementer`, `herdr-jev:reviewer`, `herdr-jev:reader`, `herdr-jev:mechanic`) são registrados já no `session.start`, a partir de uma chamada `models list --json --client claude` que roda sem bloquear a cadeia do evento (depois de `next(e)`, com catch próprio). Se essa chamada falhar, nada é registrado e o registro preguiçoso no spawn continua valendo; ele também continua registrando de novo quando modelo ou effort mudam. Sobre o prazo de registro: o `claude-code.d.ts` diz que `$.agent.register` define um tipo que a ferramenta Agent despacha "from the next turn on", e que o `$.agent.spawn` de um plugin responde a `agent.spawn` sem passar pela oferta; ele não afirma que o `$.agent.spawn` do próprio plugin espera o próximo turno. Por isso o mod registra no início e mantém o registro no spawn.

Se `models list` falhar, ou um papel vier sem `cliModel` (`"cliModel": null, "error": "..."`), o plano fica `stale`, o modelo aparece como `?` e o mod RECUSA spawnar aquele papel: `harness_run` devolve o motivo e a tarefa continua `proposed`. Não existe fallback para nomes fixos. Para recuperar, corrija o `herdr-jev` e chame `harness_plan` de novo.

O `triage` só decide o papel da tarefa (`trivial`, `routine`, `moderate`, `architectural`). Se ele falhar, a tarefa vira implementer e o plano fica `stale`.

## Papéis

| Papel | Modelo | Como roda | Quando |
| --- | --- | --- | --- |
| advisor | a própria sessão (Fable) | nunca é spawnado, estado `advisor` | triage `architectural` |
| implementer | papel `implementer` do models list | subagente `herdr-jev:implementer`, todas as tools menos `Agent`, `harness_run`, `harness_plan` | triage `routine` ou `moderate`; sempre ganha review |
| reviewer | papel `reviewer` do models list | subagente `herdr-jev:reviewer`, só `Read`, `Glob`, `Grep` (sem Bash), mais `disallowedTools` para Edit, Write, MultiEdit, NotebookEdit, Bash, Agent e as ferramentas do harness; termina com `REVIEW_GATE_VERDICT: APPROVE` ou `CHANGES_REQUIRED` | depois de cada implementer ou mechanic |
| reader | papel `reader` do models list | subagente `herdr-jev:reader`, só `Read`, `Glob`, `Grep`; termina `done` e conta como completo sem review | título com read, collect, inventory, research (qualquer triage); com triage `trivial`, também list, inspect, audit, map, summarize |
| reader (writes) | o mesmo modelo e effort do reader | subagente `herdr-jev:mechanic`, `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`, sem `Agent` nem ferramentas do harness; aparece como `reader` com a nota `writes` | título com scaffold, fixture, lint, convert, rename; triage `trivial` SEM palavra de leitura (Haiku com tools de escrita); `role: "mechanic"` manual; SEMPRE encadeia o reviewer, como o implementer |

A palavra de leitura só vale como palavra inteira (`readme` e `thread` não contam) e é ignorada quando o título começa com um verbo de escrita (`Fix the read timeout in client.ts` não vira reader: com triage `routine` vai para o implementer, com `trivial` para o mechanic). Ou seja, `Fix typo in README` (trivial) vai para o mechanic, e `Inventory adapters` vai para o reader.

Um `role` informado na tarefa (`reader`, `mechanic`, `implementer`, `advisor`) vale como override manual. Os quatro tipos de agente ficam fora da lista de agentes oferecidos ao modelo; só o mod spawna.

## Consulta antes da implementação

Depois do triage, o `harness_plan` roda `herdr-jev delegation-plan --client claude --model <modelo da sessão> --complexity <c> --available-models <modelos do models list e da sessão> --json` uma vez por complexidade presente no plano. Quando o plano de delegação do AI Harness traz o campo `consult` (hoje os perfis `claude-opus-5` e `claude-sonnet-5`, com `fable-5` em tarefas `architectural`), o mod spawna um `herdr-jev:consultant` por tarefa correspondente, só com `Read`, `Glob` e `Grep` e `disallowedTools` para escrita, shell, `Agent` e as ferramentas do harness. Ele devolve uma recomendação de decomposição, riscos e ordem, que fica em `harness_status`. A tarefa não inicia sozinha: o `harness_run` sem `taskId` e o `autoRun` a ignoram, e a sessão decide se segue a recomendação e inicia a tarefa com `harness_run taskId`. Sem o campo `consult`, ou se a consulta falhar, nada muda e o plano não fica `stale`. O custo é uma chamada do modelo de consulta por tarefa correspondente.

## Fluxo de estados

`proposed` -> `running` -> `review` -> `approved` -> `verified`.

Com `autoRun` ligado (padrão) o encadeamento é automático: `harness_plan` já inicia toda tarefa `proposed` pronta (mesmo caminho do `harness_run` sem `taskId`, respeitando `maxWorkers`) e devolve o resultado em `Auto-run:`. Sempre que um `turn.complete` liquida uma tarefa (`done`, `approved`, `verified`, `failed` ou `needs_you`), o mod inicia as próximas tarefas prontas; o encadeamento implementer/mechanic -> reviewer continua igual. Tarefa `failed` ou `needs_you` nunca é reiniciada sozinha. Com `autoRun` desligado nada inicia sem `harness_run` ou `Run ready`.

- `approved`: o reviewer deu `APPROVE`. Ainda não é `verified`. Tarefas `approved` já liberam as dependentes, mas a banda mostra `◆ approved` com `harness review pending` (ou o status do último review).
- `verified`: só o review do harness promove (botão `Refresh review`, ou sozinho com `autoReview`, abaixo). Ele roda `herdr-jev review --json` (passa `--timeout-ms 540000`, o prazo de cada judge do `herdr-jev review`, abaixo do teto de 600 s do `$.process.run`, para o CLI devolver um status não `ready` em vez de ser morto; se o processo ainda assim estourar os 600 s, o refresh aparece como `review timed out`, separado de `review failed`); se o `status` do relatório for `ready`, toda tarefa que estava `approved` quando o refresh começou vira `verified`. Qualquer outro status (`pending_*`, erro) mantém as tarefas `approved`. O `herdr-jev review` sai com código 1 sempre que o status não é `ready`, então o mod lê o JSON do stdout mesmo assim. O relatório não tem campo `verdict`: o pane mostra o `status` e o resultado de cada escopo (`verify ready, <escopo> <status>`). Durante o review a banda e o pane mostram `review running`, e um segundo refresh não roda enquanto o primeiro não termina.
- O prompt do reviewer inclui o relatório do implementer e um bloco `<<<DIFF ... DIFF>>>` com `git diff --stat` e `git diff` dos paths da tarefa (o repositório inteiro se não houver paths), gerados pelo mod no momento do spawn, a partir do cwd, com o diff limitado a 20000 caracteres e uma nota de truncamento. Só entram mudanças ainda não staged; arquivos novos não rastreados não aparecem no diff.
- `harness_run <taskId>` numa tarefa `failed` por `CHANGES_REQUIRED` reexecuta o implementer ou mechanic com o último parecer do reviewer (guardado na tarefa como `reviewReport`, até 8000 caracteres) sob o título `Previous review findings`. Se a tarefa está `needs_you` porque o reviewer não deu veredito, o rerun refaz o REVIEW, não o implementer.
- Reader vai de `running` para `done` (sem review, conta como completo). Mechanic segue o mesmo caminho do implementer.
- `failed` (review com `CHANGES_REQUIRED`, turno abortado ou spawn recusado) e `needs_you` (worker terminou com `NEEDS_YOU: <pergunta>` ou o reviewer não deu veredito) podem ser reexecutados com `harness_run <taskId>`.
- Com `autoReview` ligado, quando toda tarefa está `done` ou `approved`, pelo menos uma está `approved` e nenhum refresh está rodando, o mod dispara o `Refresh review` uma vez, em segundo plano, sem bloquear o turno. Ele nunca repete para o mesmo conjunto de tarefas aprovadas (mesmo que o review não termine `ready`); um novo `harness_plan` zera isso. O botão continua disponível.
- `all verified` só aparece quando toda tarefa está `verified` ou `done`.

## Restauração

O estado é salvo em `$.store` com a chave `state:<session id>:<cwd>`, e só o plano da sessão atual é restaurado. O formato salvo é validado (estados e papéis desconhecidos rejeitam o plano inteiro).

Ao recarregar, uma tarefa `running` volta a `proposed` se o `agentId` não aparece em `$.agent.list()`; se o agente aparece como `completed`, a tarefa vira `needs_you` (idem para um reviewer). Se `$.agent.list()` falhar, nada é resetado: workers e tarefas ficam como estavam, o plano é marcado `stale` com a nota `agent list unavailable`; um reconcile seguinte que consegue listar limpa essa marca.

## Regra de prova do reviewer

Quando um `herdr-jev:reviewer` devolve o resultado, o mod anexa como `context` (só o modelo lê) a regra: cada achado é candidato e só vale com evidência (teste ou comando que falha, medição, ou cenário concreto com arquivo:linha); reproduza antes de corrigir; diga ao usuário o que descartou e por quê; requisito que o usuário não pediu não é defeito; "aprovado sem achados" é resultado válido. Dois caminhos, cada resultado recebe a regra uma vez: o resultado `completed` da ferramenta `Agent` com `herdr-jev:reviewer` (hook `tool.call` da `Agent`) e a primeira leitura de `harness_status` depois que um reviewer iniciado pelo mod terminou. O reviewer iniciado pelo mod roda por `$.agent.spawn` em segundo plano e nunca devolve um resultado da `Agent`; o resultado dele só chega ao advisor pelo estado do plano.

## Atividade dos workers

O hook `tool.call` atribui as chamadas de ferramenta de um subagente ao worker pelo `agentId`. Só ficam o nome da ferramenta e, para Read, Edit e Write, o nome-base do arquivo, e para Glob o padrão. O padrão do Grep nunca é guardado (só `Grep`). Texto de comando Bash nunca é guardado nem exibido (só `Bash`).

## Subagente externo `herdr-jev:codex`

Protótipo da fase 4c.0 (`docs/plans/external-cli-workers.md`, seção 10a). O tipo `herdr-jev:codex` é um subagente nativo do Claude Code cuja requisição de modelo é trocada por uma execução destacada de `codex exec --json`; ele aparece na lista de tarefas, transmite ao vivo e termina com uma linha de assinatura. Fica **desligado por padrão**: a opção `codex` controla se o tipo é registrado e oferecido ao modelo.

Aviso direto: a leitura NÃO é restrita. Um worker Codex lê tudo o que o usuário lê, incluindo arquivos de credencial (`~/.codex/auth.json`, `~/.ssh`, `.env` fora da cópia). O sandbox do Codex limita só a escrita e a rede. Ligue a opção só quando isso for aceitável.

- Cópia: o mod exporta o HEAD do repositório da sessão (`git read-tree` e `git checkout-index` com um índice temporário) para um diretório sob o estado do herdr-jev, roda `git init --template=` ali, faz `git add -A -f` e um único commit com identidade fixa, `core.hooksPath=/dev/null`, `commit.gpgsign=false`, `GIT_CONFIG_GLOBAL=/dev/null` e `GIT_CONFIG_NOSYSTEM=1`. A cópia tem um commit, nenhum remote, nenhum alternates e nenhum caminho do repositório real. Nada é criado no repositório do usuário (sem branch, worktree, ref, stash ou config). O trabalho não commitado não vai para a cópia.
- Filtros: os drivers `filter.<nome>.smudge|process|required` do repositório são neutralizados na exportação. Arquivos filtrados (LFS, git-crypt) aparecem para o Codex como estão armazenados, não como estão no checkout, e um patch que os toque pode não aplicar na árvore real.
- Resultado: um arquivo `.patch` (`git diff --binary` da cópia contra o commit único, modo 0600) em `codex-patches/` no diretório de estado, mais `git diff --stat` e os comandos exatos no relatório: primeiro `git -C <repo> apply --stat --check <patch>`, depois `git -C <repo> apply <patch>`. O relatório avisa que o patch foi calculado contra o HEAD (trabalho não commitado fica de fora) e pode adicionar arquivos e symlinks. O patch nunca é aplicado. A cópia é removida ao fim, com ou sem mudanças. Se o grupo de processos do Codex não puder ser parado, nada é tocado e o relatório diz como matá-lo.
- Invocação: `codex exec --json --skip-git-repo-check --ignore-user-config -C <cópia> -s workspace-write -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c sandbox_workspace_write.network_access=false -c 'sandbox_workspace_write.writable_roots=[]' --add-dir <tmp privado> [-m <modelo>] -`. O prompt segue por stdin a partir de um arquivo 0600, fora do `ps`. `--ignore-user-config` descarta a config do usuário (incluindo os servidores MCP) e, por isso, ignora o proxy do usuário (`openai_base_url`), o provider e o modelo padrão: o Codex usa direto o login do ChatGPT em `CODEX_HOME` contra o backend padrão. Ele NÃO descarta as regras de execpolicy (`.rules`) em `CODEX_HOME`: dentro do sandbox o Codex pode rodar sem aprovação os prefixos de comando que o usuário já permitiu (a escrita continua confinada à cópia e a leitura continua irrestrita). `TMPDIR` aponta para um diretório privado da execução. As variáveis `GIT_*`, `OLDPWD` e qualquer variável cujo valor seja o caminho do repositório são removidas do ambiente do Codex, e `PWD` aponta para a cópia.
- Sessões: a execução não usa `--ephemeral`, então prompt e saída das ferramentas ficam em `~/.codex/sessions` (e é de lá que sai o modelo quando os eventos não o dizem).
- Modelo e assinatura: `codex-model: <id>` na primeira linha do prompt escolhe o modelo (`-m`), validado por classe de caracteres. A linha final é `— answered by codex, <modelo>` com o modelo lido dos eventos do Codex e, na falta, do registro da sessão em `$CODEX_HOME/sessions` (`~/.codex` sem `CODEX_HOME`). Se nenhum dos dois o nomeia, o relatório diz `requested <id>, unconfirmed` ou `unknown model`; nunca assina um modelo que não respondeu.
- Controle do processo: o lançador roda destacado (`setsid`) com `timeout --foreground -k 10` (máximo `codexMaxMinutes`, padrão 30) e um arquivo de lease que cada leitura do mod renova; sem renovação por 60 s, o lançador mata o próprio grupo. `session.end` e `turn.complete` do agente matam e liquidam a execução; aborto, fechamento do stream e erro fazem o mesmo e guardam o patch. O estado da execução fica no `$.store` do mod, não em memória, em chaves `codex-agent:<id da sessão>:<id do agente>`: `session.end` (só com a opção `codex` ligada) varre apenas as chaves da própria sessão e nunca toca execuções de outras sessões. A chave é apagada quando o turno do agente termina (`turn.complete`) ou a sessão acaba. Antes de sinalizar, o mod confere que o líder do grupo ainda é o lançador original (pgid e hora de início em `/proc/<pid>/stat`) e ignora em silêncio um pid reaproveitado. Se o líder já saiu mas restam membros no grupo, o script só sinaliza quando o cwd de algum membro (`/proc/<pid>/cwd`) resolve dentro da pasta `work` da execução; caso contrário imprime `gone` e não envia nada. Cada passo transmite por até 7 s e termina na tool interna `codex_progress`.
- Barreiras: só a sessão principal pode iniciar o agente; ele é recusado em modo `plan`, por subagente, teammate, workflow e fork. A definição de fallback (Haiku) tem apenas `codex_progress` e `SubagentHandback` como tools, e um `.catch` no `turn.step` responde com recusa em vez de deixar um modelo Claude responder. Um agente `herdr-jev:codex` sem estado de execução também é recusado.
- Limites: sem follow-up (a segunda mensagem responde que não é suportado), sem modo teammate, só Codex, só Linux (`setsid`, `ps`, `find -newermt`, `timeout`, `node` no PATH). Restos de execuções que o mod não conseguiu matar não são varridos sozinhos.
- Dependências de comportamento não documentado do engine ficam em `hooks/external.ts` (`ENGINE`): orçamento do hook (`HOOK_BUDGET_MS`, conferido por tipo contra `HookBudget['ms']`), nome `SubagentHandback`, prefixos `<system-reminder>` e `[handback-send-enforce]`.

## Configuração (`userConfig`)

- `herdrJevBin` (padrão `herdr-jev`): executável, resolvido pelo PATH.
- `maxWorkers` (padrão `3`): máximo de tarefas `running` ao mesmo tempo. Reviewers não contam.
- `autoRun` (padrão `true`): `harness_plan` e cada tarefa liquidada iniciam sozinhos as tarefas prontas.
- `scopeMode` (padrão `enforce`), `runbook` (vazio), `alwaysAllowSkills` e `alwaysAllowAgents`: ver a seção Scope.
- `autoReview` (padrão `false`): dispara o review do harness uma vez quando tudo está `done` ou `approved` e há ao menos uma `approved`.
- `prGateAsk` (padrão `false`): ver PR gate.
- `delegation` (padrão `false`): ver Juiz e delegação.
- `panes` (padrão `false`) e `watchClaudeAgents` (padrão `false`): ver Panes.
- `failover` (padrão `false`), `autoResume` (padrão `false`) e `maxWaitMinutes` (padrão `360`): ver Failover e espera.
- `codex` (padrão `false`): registra e oferece o agente `herdr-jev:codex`. `codexMaxMinutes` (padrão `30`): tempo máximo de uma execução do Codex.

## Limites conhecidos

- O mod é observacional: não nega nada e não muda permissões. Workers só nascem por `harness_plan` e `turn.complete` (com `autoRun`), `harness_run`, pelo botão `Run ready` ou pelo encadeamento implementer/mechanic -> reviewer em `turn.complete`; nunca por um hook de render. A restrição de ferramentas dos tipos de agente vem de `tools` e `disallowedTools` do `$.agent.register`.
- Spawn de reviewer usa o mesmo claim atômico do `startTask` (`reviewStarting`), então `harness_run` em paralelo, `Run ready`, o encadeamento automático e reload nunca criam dois reviewers para a mesma tarefa, nem dois workers para a mesma tarefa.
- `$` não pode ser passado entre arquivos do mod (regra do validador), então `cli.ts` e `workers.ts` recebem portas (`run`, `spawn`, `register`) em vez de `$`.
- O spawn de um plugin sempre roda em background; não existe campo `background` em `$.agent.spawn`, nem `effort`: o effort vai no tipo registrado.
- O review do harness é manual (`Refresh review`) a menos que `autoReview` esteja ligado.
- Smoke test do harness mod: `claude plugin validate` e `claude plugin test` cobrem comportamento de plano, spawn, reviewer e restauração; validação local é pré-requisito para mudanças.
- Com a opção `odd` ligada (padrão desligado): `/harness feature <nome> <pedido>` cria o documento da feature fora do repo, `harness_task_add` e `harness_task_done` o editam e a tarefa só fica verde com evidência conferida (commit existente, comando com saída 0 registrada ou reexecutada, arquivos alterados no git). O pane mostra a barra feito/total e o selo de etapa. Sem feature aberta, o `tool.call` só passa adiante.
- Limite conhecido do ODD: a data de um commit pode ser forjada com `GIT_COMMITTER_DATE`. A checagem de evidência aceita isso, porque exige fraude deliberada e o sha fica registrado no documento da feature.

## Propostas e shadow do roteador
Flag `improve` (padrao desligada): ao iniciar a sessao, minera `~/.claude/failed-attempts.jsonl` e `~/.local/state/herdr-jev/events.jsonl` e lista no pane, em `Propostas`, ate 3 propostas com Approve, Reject e View diff. Nada e aplicado antes do Approve. Opcao `router` (`external` por padrao): grava em `~/.local/state/herdr-jev/route-shadow.jsonl` o que o juiz do harness roteraria para cada Agent; `harness` desliga o shadow. `herdr-jev router compare` compara com o route-log externo (`EXTERNAL_ROUTE_LOG`, padrao `~/.config/herdr-jev/external-route-log.jsonl`).
