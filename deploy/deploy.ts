import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;

  const hush = await deploy("HushDuel", { from: deployer, log: true });
  console.log(`HushDuel contract: `, hush.address);
};
export default func;
func.id = "deploy_hushDuel";
func.tags = ["HushDuel"];
