---
name: port-rust
description: Auditoria de performance para decidir se vale portar funções quentes (hot functions) para Rust, usando o fast-anything (github.com/EL4CTEO/fast-anything). Fluxo medido do início ao fim — profile, triagem por Amdahl, alternativas mais baratas, porte de uma função por vez, prova de paridade com chamadas reais gravadas, bench ponta a ponta e relatório go/no-go. Carregue quando pedirem para auditar um sistema, achar hot path, "vale a pena Rust", portar função lenta para Rust ou comparar ganho antes de trocar de stack. A ferramenta suporta Python, JS/TS, Ruby, Java, Kotlin, Go, PHP, C/C++, C#, R e PowerShell.
---

# port-rust — auditar e portar só o que é lento

Usada principalmente pelo agente `rust` (escreve o porte) e pelo `qa` (revisa o código e a decisão), e por qualquer agente que receba uma auditoria de performance. O objetivo **não é portar**: é **decidir com número se vale a pena**. O entregável é um relatório go/no-go, não uma reescrita.

Base: [fast-anything](https://github.com/EL4CTEO/fast-anything) (MIT ou Apache-2.0). A ferramenta mede, grava, compila, confere e troca; **quem escreve o Rust é o agente**. Esta skill foi escrita a partir do README e do `SKILL.md` do upstream na versão 1.5.0. Não executei a ferramenta ao escrever isto: confirme comandos e flags com `fast-anything --help` e `fast-anything doctor` antes de depender deles.

> Projeto novo: a primeira versão estável (1.0.0) saiu em 2026-12-01. Trate como experimental, fixe a versão e leia o que ela injeta no app antes de rodar em código de cliente.

## Quem faz o quê

| Papel | Agente | Faz |
|---|---|---|
| Medir, triar, escrever o porte, rodar `verify` | `rust` | Passos 1 a 5 |
| Revisar o diff, ampliar os testes de paridade, contestar a decisão | `qa` | Passo 5 e o relatório |
| Dado de cliente na gravação, cifra, fronteira de confiança | `security` | Pré-checagem e passo 4 |
| Toolchain Rust no CI, build por arquitetura, deploy da lib nativa | `devops` | Só se a decisão for adotar |
| Auditoria que cruza vários sistemas | `lead` | Coordena; cada sistema é uma rodada |

## Pré-checagem (antes de rodar qualquer coisa)

1. **Ambiente de dev ou staging, nunca produção.** O `scan` executa o app com instrumentação, o `port` grava chamadas reais e o `enable` edita o módulo da função.
2. **Branch própria e árvore limpa** (`git status`). Quem desfaz é o `fast-anything disable` e o git, não a memória.
3. **Workload representativo**: o comando que o usuário roda de verdade, com volume realista. Não rode a suíte de testes como workload.
4. **Dado sensível**: a gravação guarda argumentos e retornos reais e eles vão para o `TASK.md` que o agente lê. Se o sistema tem dado pessoal ou de cliente (LGPD), grave com dados sintéticos ou anonimizados, e não faça commit da pasta `.fast/`.
5. `fast-anything doctor` para ver runtime e Rust instalados. **Instalar a ferramenta (`npm i -g @el4cteo/fast-anything` ou `cargo install fast-anything`) muda o ambiente: peça confirmação do usuário antes.**

## Fluxo

1. **Scan**: `fast-anything scan -- <comando do app>`. Para servidor ou GUI, `--duration 30`. `--calibrate` mede o overhead do profiler; `--explain` confere o setup sem rodar. Anote os candidatos marcados "port it" e o porquê de cada ✗ (I/O, aleatoriedade, estado global, função no script de entrada).
2. **Triagem sem portar** (tabela de Amdahl abaixo): descarte o que não pode render, **antes** de gastar porte.
3. **Alternativas mais baratas** (seção abaixo) para cada candidato que sobrou. Se uma resolve, pare aqui.
4. **Porte, uma função por vez**: `fast-anything port <id>`. Leia o `TASK.md` inteiro: ele nomeia o arquivo editável (`src/lib.rs` ou `src/port.rs`) e traz exemplos reais. O agente `rust` escreve o Rust com a mesma semântica (pontos de código Unicode, faixa de inteiros, ordem das operações de ponto flutuante, casos de erro). Não use `fast-anything go`: ele chama um agente por conta própria e pula a revisão.
5. **Verify e revisão**: `fast-anything verify <id>`. Se falhar, leia a chamada que falhou e corrija; **nunca edite as gravações**. Depois que passar, o `qa` revisa o diff e amplia a paridade (próxima seção).
6. **Bench**: `fast-anything enable <id>` e `fast-anything bench` (mede o app inteiro, original contra Rust, com controle de ruído A/A). Depois `fast-anything report`.
7. **Decisão**: preencha o relatório. Desfazer: `fast-anything disable <id>` ou `FAST_ANYTHING_DISABLE=1` numa execução.

## Triagem por Amdahl

Se a função ocupa a fração `p` do tempo, o ganho do app inteiro nunca passa de `1 / (1 − p)`, por mais rápido que fique o Rust.

| `p` (parte do tempo) | Teto de ganho end-to-end |
|---|---|
| 2% | 1,02× |
| 5% | 1,05× |
| 20% | 1,25× |
| 50% | 2× |
| 80% | 5× |

Com ganho `s` só na função: `1 / ((1 − p) + p / s)`. Exemplo: `p` = 30% e função 50× mais rápida dá 1,42× no app, e o teto é 1,43×. O upstream manda ignorar o que está abaixo de 2% da execução.

## Alternativas antes de Rust

Compare sempre contra a **melhor versão idiomática**, não contra a versão ingênua. Muito ganho dos demos do upstream vem de algoritmo quadrático. Suba na ordem e pare na primeira que resolve:

1. Algoritmo ou estrutura de dados melhor (complexidade, índice, `set` no lugar de lista).
2. Biblioteca nativa que já existe para a linguagem (ex.: NumPy, rapidfuzz, funções internas do PHP).
3. Cache ou memoização, e remover trabalho repetido.
4. Consulta e índice de banco, N+1, lote (quando o tempo está em I/O, Rust não ajuda).
5. Paralelismo na própria linguagem.
6. **Só então** o porte para Rust.

## Candidato bom e candidato ruim

- **Bom**: função pura e determinística, entrada e saída em dado simples (número, string, lista, mapa), laço CPU-bound pesado, chamada rara com muito trabalho dentro. O fast-anything porta o laço mais externo que conseguir, para o app atravessar para o Rust uma vez, não milhões.
- **Ruim**: I/O, rede, banco, aleatoriedade, relógio, estado global, objeto de framework (ex.: model do Eloquent), código dominado por serialização ou por espera. A maioria dos apps web fica aqui: o gargalo é I/O e um porte não muda nada.

## Regra de decisão

Limiares sugeridos, não verdade: o dono do sistema ajusta.

- **Descartar**: função abaixo de 2% do tempo, ou teto de Amdahl abaixo de 1,2×.
- **Vale portar para medir**: teto de 1,25× ou mais (função com 20% do tempo ou mais), e nenhuma alternativa barata resolveu.
- **Vale adotar**: ganho **medido** end-to-end de 1,3× ou mais (ou a meta de custo/latência atingida), mantido com a CPU que a produção realmente dá, `verify` e revisão do `qa` limpos, e custo de manutenção aceito pelo time.
- Ganho abaixo disso: registre o número, deixe a função em paz e diga que o gargalo está em outro lugar.

## Armadilhas de medição

- **Os portes usam várias threads** (`available_parallelism`). O ganho do app inteiro cresce com o número de núcleos da máquina do benchmark. Em servidor com muitos workers ou container com limite de CPU, o ganho real é menor. Meça também com a CPU limitada ao que a produção dá (ex.: `taskset -c 0` no Linux, ou o limite do cgroup) e relate os dois números.
- **Os números do README são o melhor caso**: demos CPU-bound (dedupe fuzzy, Mandelbrot), de 3× a 337×. Sistema real costuma ficar bem abaixo. Não prometa o número do demo.
- **A ferramenta só prova o que gravou**: até 500 chamadas reais, mais casos de borda (NaN, ±infinito, -0.0, vazio, não-ASCII, entrada maior); a cada 5ª chamada fica escondida do agente. Se o workload não cobre uma ramificação, a paridade dela não foi provada. O `qa` deve acrescentar teste diferencial (original contra porte) com entradas geradas, em especial para Unicode, estouro de inteiro, ordem de ponto flutuante e erros.
- **Porte mais lento por chamada fica desligado**: confira o `bench`, não só o `verify`.
- **Custo fora do benchmark**: Rust no CI, build por arquitetura do servidor, biblioteca nativa no deploy, depuração atravessando a fronteira, e quem do time mantém o código.

## Linguagens que o time usa

- **PHP/Laravel**: suportado (PHP 8.1+, via extensão FFI). Confirme a configuração de FFI do servidor **real** (`ffi.enable`; o padrão do PHP restringe o uso) antes de prometer ganho em produção. Código web Laravel quase sempre perde tempo em I/O e Eloquent, então a triagem costuma descartar quase tudo. Candidatos reais são rotinas CPU-bound de relatório, importação, parsing e cálculo em lote.
- **Python e Node/TS**: suportados com binding nativo (PyO3, napi-rs). Fluxo igual.
- Linguagens que já compilam para código nativo (Go de laço apertado, C) tendem a render menos; o `verify` diz quando não vale.

## Relatório (entregável)

```
Sistema / commit / comando do workload:
Ambiente da medição (CPU, núcleos, limite de CPU) e versão do fast-anything:
Candidatos do scan: função, % do tempo, "port it" ou ✗ (motivo)
Triagem: teto de Amdahl por candidato, alternativas barata testadas
Porte: função, resultado do verify (casos), revisão do qa
Bench: app inteiro antes/depois, por chamada, com CPU livre e com CPU limitada, ruído A/A
Decisão: descartar | manter só o porte medido | adotar — e o motivo em uma frase
Não medido / risco: o que ficou de fora
Como desfazer:
```

## Não faça

- Não portar sem scan, nem função fora de "port it" (se for ✗, diga o porquê e sugira isolar a lógica pura em módulo próprio).
- Não habilitar porte que não passou no `verify`, nem editar as gravações para passar.
- Não editar a função original: o bloco adicionado ao módulo faz a troca.
- Não rodar em produção, não commitar `.fast/` com dado real, não instalar a ferramenta sem confirmação.
- Não declarar ganho sem `bench` do app inteiro. "A função ficou 50× mais rápida" não é "o sistema ficou mais rápido".
