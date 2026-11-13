import { task } from "hardhat/config";
import type { TaskArguments } from "hardhat/types";

const STATUS = ["None", "Open", "Active", "Revealing", "Finished", "Forfeited", "Cancelled"];

/**
 * Prints the public state of a duel and its ciphertext handles.
 *   npx hardhat --network sepolia hush:game --id 1
 */
task("hush:game", "Prints the public state of a Hush duel")
  .addParam("id", "Duel id")
  .setAction(async function (args: TaskArguments, hre) {
    const { ethers, deployments } = hre;
    const d = await deployments.get("HushDuel");
    const hush = await ethers.getContractAt("HushDuel", d.address);
    const g = await hush.getGame(args.id);
    console.log(`HushDuel ${d.address} duel #${args.id}`);
    console.log(`  players  : ${g.players[0]} vs ${g.vsBot ? "bot" : g.players[1]}`);
    console.log(
      `  status   : ${STATUS[Number(g.status)]}, round ${Number(g.round) + 1 > 5 ? 5 : Number(g.round) + 1}/5`,
    );
    console.log(
      `  moved    : ${Number(g.movedMask).toString(2).padStart(2, "0")}  peeked: ${Number(g.peekMask).toString(2).padStart(2, "0")}`,
    );
    if (Number(g.status) === 4)
      console.log(`  result   : ${g.finalScore[0]} : ${g.finalScore[1]} (winner seat ${g.winner})`);
    for (const seat of [0, 1]) console.log(`  hand[${seat}]  : ${(await hush.getHand(args.id, seat)).join(" ")}`);
    console.log(`  outcomes : ${(await hush.getOutcomes(args.id)).join(" ")}`);
  });
